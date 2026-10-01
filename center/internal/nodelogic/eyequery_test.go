package nodelogic

import (
	"sync"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// queryRecorder 记录每次查询的三键，并按 sessionID 返回预设结果与事实。
type queryRecorder struct {
	mu    sync.Mutex
	calls []string // "host|agent|sessionID"
	out   map[string]string
	facts map[string]map[string]string
}

func (q *queryRecorder) fn(host, agent, sessionID string) (string, string, map[string]string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.calls = append(q.calls, host+"|"+agent+"|"+sessionID)
	if r, ok := q.out[sessionID]; ok {
		return r, "详情-" + sessionID, q.facts[sessionID]
	}
	return "ok", "", nil
}

// newQuerySheet 建一张两会话的活动表。
func newQuerySheet(t *testing.T) *sheet.Sheet {
	t.Helper()
	sh := sheet.New(5, nil)
	sh.EnsureNodeForHost("opencode", "h1", "S1", nil)
	sh.EnsureNodeForHost("opencode", "h2", "S2", nil)
	return sh
}

// Test查询EYEArrayMode 数组模式：逐个对象查询，结果按原顺序汇总，三键透传。
func Test查询EYEArrayMode(t *testing.T) {
	sh := newQuerySheet(t)
	rec := &queryRecorder{out: map[string]string{"S1": "ok", "S2": "not_found"}}
	base.SetRuntime(&base.Runtime{Sheet: sh, QuerySession: rec.fn})
	defer base.SetRuntime(nil)

	arr := QueryEye(map[string]any{
		"sessions": []any{
			map[string]any{"sessionID": "S1", "agent": "opencode", "host": "h1"},
			map[string]any{"sessionID": "S2", "agent": "opencode", "host": "h2"},
		},
	}, "", "")
	if len(arr) != 2 {
		t.Fatalf("数组长度 = %d, want 2", len(arr))
	}
	first, _ := arr[0].(map[string]any)
	if first["sessionID"] != "S1" || first["result"] != "ok" || first["host"] != "h1" {
		t.Fatalf("第一条 = %v", first)
	}
	second, _ := arr[1].(map[string]any)
	if second["sessionID"] != "S2" || second["result"] != "not_found" {
		t.Fatalf("第二条 = %v", second)
	}
	// 结果顺序必须与数组一致（并发只影响调用先后，不影响结果落位）。
	if first["sessionID"] != "S1" || second["sessionID"] != "S2" {
		t.Fatalf("结果顺序错位: %v / %v", first, second)
	}
	// 调用集合必须覆盖两条（并发下先后不保证）。
	got := map[string]bool{}
	for _, c := range rec.calls {
		got[c] = true
	}
	if !got["h1|opencode|S1"] || !got["h2|opencode|S2"] {
		t.Fatalf("调用缺失: %v", rec.calls)
	}
}

// Test查询EYEArrayDirectInput 数组直接作为数据包进来（读取「命中所有」直接输出
// 数组）：整包就是待查清单，不依赖 arrayField 字段名。
func Test查询EYEArrayDirectInput(t *testing.T) {
	sh := newQuerySheet(t)
	rec := &queryRecorder{out: map[string]string{"S1": "ok", "S2": "error"}}
	base.SetRuntime(&base.Runtime{Sheet: sh, QuerySession: rec.fn})
	defer base.SetRuntime(nil)

	arr := QueryEye([]any{
		map[string]any{"sessionID": "S1", "agent": "opencode", "host": "h1"},
		map[string]any{"sessionID": "S2", "agent": "opencode", "host": "h2"},
	}, "", "")
	if len(arr) != 2 {
		t.Fatalf("数组长度 = %d, want 2", len(arr))
	}
	if m, _ := arr[1].(map[string]any); m["result"] != "error" {
		t.Fatalf("第二条 = %v", m)
	}
}

// Test查询EYESingleMode 单元素数组：只查那一条。
func Test查询EYESingleMode(t *testing.T) {
	sh := newQuerySheet(t)
	rec := &queryRecorder{out: map[string]string{"S1": "timeout"}}
	base.SetRuntime(&base.Runtime{Sheet: sh, QuerySession: rec.fn})
	defer base.SetRuntime(nil)

	arr := QueryEye(map[string]any{
		"sessions": []any{map[string]any{"sessionID": "S1", "agent": "opencode", "host": "h1"}},
	}, "", "")
	if len(arr) != 1 {
		t.Fatalf("数组长度 = %v, want 1", len(arr))
	}
	if first, _ := arr[0].(map[string]any); first["result"] != "timeout" {
		t.Fatalf("单条结果 = %v", first)
	}
	if len(rec.calls) != 1 {
		t.Fatalf("应只查一条, calls=%v", rec.calls)
	}
}

// Test查询EYEFallbackAllSessions 数组取不到 → 枚举活动表里的所有会话。
func Test查询EYEFallbackAllSessions(t *testing.T) {
	sh := newQuerySheet(t)
	rec := &queryRecorder{}
	base.SetRuntime(&base.Runtime{Sheet: sh, QuerySession: rec.fn})
	defer base.SetRuntime(nil)

	arr := QueryEye(map[string]any{}, "", "")
	if len(arr) != 2 {
		t.Fatalf("应枚举两条会话, 数组长度 = %v", len(arr))
	}
	seen := map[string]bool{}
	for _, it := range arr {
		m, _ := it.(map[string]any)
		seen[m["sessionID"].(string)] = true
	}
	if !seen["S1"] || !seen["S2"] {
		t.Fatalf("枚举结果缺会话: %v", seen)
	}
}

// Test查询EYEBackfillIdentity 对象只给 sessionID 时，agent/host 从表里补齐。
func Test查询EYEBackfillIdentity(t *testing.T) {
	sh := newQuerySheet(t)
	rec := &queryRecorder{}
	base.SetRuntime(&base.Runtime{Sheet: sh, QuerySession: rec.fn})
	defer base.SetRuntime(nil)

	QueryEye(map[string]any{"sessions": []any{map[string]any{"sessionID": "S2"}}}, "", "")
	if len(rec.calls) != 1 || rec.calls[0] != "h2|opencode|S2" {
		t.Fatalf("应从表补齐 host/agent: %v", rec.calls)
	}
}

// Test查询EYECustomFields 会话字段可自定义（三键换名）。
func Test查询EYECustomFields(t *testing.T) {
	sh := newQuerySheet(t)
	rec := &queryRecorder{}
	base.SetRuntime(&base.Runtime{Sheet: sh, QuerySession: rec.fn})
	defer base.SetRuntime(nil)

	QueryEye(map[string]any{
		"列表": []any{map[string]any{"编号": "S1", "归属": "opencode", "主机": "h1"}},
	}, "列表", "编号;归属;主机")
	if len(rec.calls) != 1 || rec.calls[0] != "h1|opencode|S1" {
		t.Fatalf("自定义字段读取失败: %v", rec.calls)
	}
}

// Test查询EYEStringElements 数组元素是纯字符串时按会话 ID 处理。
func Test查询EYEStringElements(t *testing.T) {
	sh := newQuerySheet(t)
	rec := &queryRecorder{}
	base.SetRuntime(&base.Runtime{Sheet: sh, QuerySession: rec.fn})
	defer base.SetRuntime(nil)

	arr := QueryEye(map[string]any{"sessions": []any{"S1"}}, "", "")
	if len(arr) != 1 || len(rec.calls) != 1 || rec.calls[0] != "h1|opencode|S1" {
		t.Fatalf("字符串元素应按会话 ID 处理: %v / %v", len(arr), rec.calls)
	}
}

// Test查询EYEExplicitEmptyArray 显式空数组 = 零查询（不退化成全表兜底）：
// 枚举会话(可疑) 没筛到时会话就是空数组，此时一条都不查。
func Test查询EYEExplicitEmptyArray(t *testing.T) {
	sh := newQuerySheet(t)
	rec := &queryRecorder{}
	base.SetRuntime(&base.Runtime{Sheet: sh, QuerySession: rec.fn})
	defer base.SetRuntime(nil)

	arr := QueryEye(map[string]any{"sessions": []any{}}, "", "")
	if len(arr) != 0 {
		t.Fatalf("显式空数组应查零个, 数组长度 = %v", len(arr))
	}
	if len(rec.calls) != 0 {
		t.Fatalf("显式空数组不应发起查询: %v", rec.calls)
	}
}

// Test查询EYERunnerDispatch 锁死引擎分发：节点名「查询 EYE」→ 查询EYE 函数，
// 配置项「数组字段/会话字段」按名字取到。
func Test查询EYERunnerDispatch(t *testing.T) {
	sh := newQuerySheet(t)
	rec := &queryRecorder{}
	base.SetRuntime(&base.Runtime{Sheet: sh, QuerySession: rec.fn})
	defer base.SetRuntime(nil)

	out, err := runNode(base.NodeContext{
		ID:   "test#查询 EYE",
		Name: "Query Eye",
		Values: map[string]string{
			"arrayField":    "列表",
			"sessionFields": "编号;归属;主机",
		},
		Packet: map[string]any{
			"列表": []any{map[string]any{"编号": "S1", "归属": "opencode", "主机": "h1"}},
		},
	})
	if err != nil {
		t.Fatalf("runNode: %v", err)
	}
	arr, _ := out.([]any)
	if len(arr) != 1 || len(rec.calls) != 1 || rec.calls[0] != "h1|opencode|S1" {
		t.Fatalf("分发/配置接线失败: 数组长度=%v calls=%v", len(arr), rec.calls)
	}
}

// Test查询EYENoRuntime 无 runtime 时安全降级：结果 ok、不 panic。
func Test查询EYENoRuntime(t *testing.T) {
	base.SetRuntime(nil)
	arr := QueryEye(map[string]any{"sessions": []any{map[string]any{"sessionID": "S1"}}}, "", "")
	if len(arr) != 1 {
		t.Fatalf("数组长度 = %d", len(arr))
	}
	if first, _ := arr[0].(map[string]any); first["result"] != "ok" {
		t.Fatalf("无 runtime 应降级 ok: %v", first)
	}
}
