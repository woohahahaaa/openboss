package nodelogic

import (
	"encoding/json"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// newChainSheet 建一张带父子关系的活动表：父 P 挂两个子 C1(working)、C2(stopped)。
func newChainSheet(t *testing.T) *sheet.Sheet {
	t.Helper()
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	sh.EnsureNodeForHost("opencode", "h1", "P", nil)
	sh.EnsureNodeForHost("opencode", "h1", "C1", []string{"P"})
	sh.EnsureNodeForHost("opencode", "h1", "C2", []string{"P"})
	rec := base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "C2",
		WriteField: "State", NewValue: "stopped", Mode: "writeThenRead",
	})
	if r, _ := rec["record"].(map[string]any); r == nil || r["State"] != "stopped" {
		t.Fatalf("C2 置 stopped 失败: %v", rec["record"])
	}
	return sh
}

// Test子会话状态判断Count 数量语义：命中状态清单的 child 个数 + 命中列表。
func Test子会话状态判断Count(t *testing.T) {
	newChainSheet(t)
	defer base.SetRuntime(nil)
	out := ChildCheck(map[string]any{
		"sessionID":       "P",
		"childSessionIDs": []string{"C1", "C2"},
	}, "working;subsession_working", "State")
	if out["count"] != 1 {
		t.Fatalf("数量 = %v, want 1（C1）", out["count"])
	}
	if out["childCount"] != 2 {
		t.Fatalf("子会话数 = %v, want 2", out["childCount"])
	}
	hit, _ := out["matched"].([]any)
	if len(hit) != 1 || hit[0] != "C1" {
		t.Fatalf("命中 = %v, want [C1]", hit)
	}
	if out["sessionID"] != "P" {
		t.Fatalf("上游字段应透传: %v", out["sessionID"])
	}
}

// Test子会话状态判断Zero 没有命中：数量 0（判断交给下游条件节点）。
func Test子会话状态判断Zero(t *testing.T) {
	newChainSheet(t)
	defer base.SetRuntime(nil)
	out := ChildCheck(map[string]any{
		"sessionID":       "P",
		"childSessionIDs": []string{"C1", "C2"},
	}, "stopped;sick", "State")
	if out["count"] != 1 {
		t.Fatalf("数量 = %v, want 1（C2 停着）", out["count"])
	}
	out = ChildCheck(map[string]any{
		"sessionID":       "P",
		"childSessionIDs": []string{"C1", "C2"},
	}, "sick", "State")
	if out["count"] != 0 {
		t.Fatalf("无命中应 0: %v", out["count"])
	}
}

// Test子会话状态判断DefaultStates 状态清单留空 = 默认 working;subsession_working。
func Test子会话状态判断DefaultStates(t *testing.T) {
	newChainSheet(t)
	defer base.SetRuntime(nil)
	out := ChildCheck(map[string]any{
		"sessionID":       "P",
		"childSessionIDs": []string{"C1", "C2"},
	}, "", "")
	if out["count"] != 1 {
		t.Fatalf("默认状态清单应命中 C1: %v", out["count"])
	}
}

// Test子会话状态判断SheetFallback 包里没有 childSessionIDs 时按 sessionID 查表取孩子。
func Test子会话状态判断SheetFallback(t *testing.T) {
	newChainSheet(t)
	defer base.SetRuntime(nil)
	out := ChildCheck(map[string]any{"sessionID": "P"}, "", "")
	if out["count"] != 1 || out["childCount"] != 2 {
		t.Fatalf("表回退: 数量=%v 子会话数=%v", out["count"], out["childCount"])
	}
}

// Test子会话状态判断NoSheet 无表时安全降级：数量 0、不 panic。
func Test子会话状态判断NoSheet(t *testing.T) {
	base.SetRuntime(nil)
	base.SetSheet(nil)
	out := ChildCheck(map[string]any{"sessionID": "P"}, "", "")
	if out["count"] != 0 || out["childCount"] != 0 {
		t.Fatalf("无表应 0: %v / %v", out["count"], out["childCount"])
	}
}

// Test子会话状态判断RunnerDispatchAux 分发：节点名与新名一致，状态清单走外接输入口（常量）。
func Test子会话状态判断RunnerDispatchAux(t *testing.T) {
	newChainSheet(t)
	defer base.SetRuntime(nil)
	out, err := runNode(base.NodeContext{
		ID:     "test#ChildCheck",
		Name:   "Child Check",
		Values: map[string]string{"field": "State"},
		Packet: map[string]any{"sessionID": "P", "childSessionIDs": []string{"C1", "C2"}},
		Aux: map[string]map[string]any{
			"test#ChildCheck": {"states": map[string]any{"value": "stopped"}},
		},
	})
	if err != nil {
		t.Fatalf("runNode: %v", err)
	}
	outMap, _ := out.(map[string]any)
	if outMap["count"] != 1 {
		t.Fatalf("常量外接 stopped 应命中 C2: %v", outMap["count"])
	}
}

// Test条件判断ArrayEmptiness 为空/非空 按原始值判断数组字段。
func Test条件判断ArrayEmptiness(t *testing.T) {
	规则 := `[{"name":"hasChild","match":"all","conds":[{"field":"childSessionIDs","op":"notEmpty","value":""}]}]`
	hit := Condition(map[string]any{"childSessionIDs": []string{"C1"}}, 规则)
	if hit["matched"] != "hasChild" {
		t.Fatalf("非空数组应命中 有child, got %v", hit["matched"])
	}
	miss := Condition(map[string]any{"childSessionIDs": []string{}}, 规则)
	if miss["matched"] != "other" {
		t.Fatalf("空数组应走 其他, got %v", miss["matched"])
	}
}

// TestEntry1ChainFullFlow 入口1 全链路（真实引擎 + 真实 sheet），按
// eye-entry1-flow.html 的逻辑：①②④ → 查会话 → 有 child？→ 数量>0？→
// subsession_working / working；③ stopped 不动；五类之外不处理。
func TestEntry1ChainFullFlow(t *testing.T) {
	sh := newChainSheet(t)
	defer base.SetRuntime(nil)
	base.SetSheet(sh)
	eng := entry1TestEngine(t)

	ev := map[string]any{"sessionID": "P", "eventType": "user_text_input", "agent": "opencode", "host": "h1"}
	if err := eng.Run(ev); err != nil {
		t.Fatalf("Run: %v", err)
	}
	pn, _ := sh.Find("P")
	if pn.State != sheet.StateSubsessionWorking {
		t.Fatalf("有活跃 child: P.State = %q, want subsession_working", pn.State)
	}
	c2, _ := sh.Find("C2")
	if c2.State != sheet.StateStopped {
		t.Fatalf("child 记录不应被父事件改写: C2.State = %q", c2.State)
	}

	// child 全停 → working。
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "C1",
		WriteField: "State", NewValue: "stopped", Mode: "writeThenRead",
	})
	if err := eng.Run(ev); err != nil {
		t.Fatalf("Run2: %v", err)
	}
	pn, _ = sh.Find("P")
	if pn.State != sheet.StateWorking {
		t.Fatalf("child 全停: P.State = %q, want working", pn.State)
	}
}

// TestEntry1ChainAgentTextStopped 入口1 ③：Agent 输出文字且当前 stopped → 不动。
func TestEntry1ChainAgentTextStopped(t *testing.T) {
	sh := newChainSheet(t)
	defer base.SetRuntime(nil)
	base.SetSheet(sh)
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "P",
		WriteField: "State", NewValue: "stopped", Mode: "writeThenRead",
	})
	eng := entry1TestEngine(t)
	if err := eng.Run(map[string]any{"sessionID": "P", "eventType": "agent_text_output", "agent": "opencode", "host": "h1"}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	pn, _ := sh.Find("P")
	if pn.State != sheet.StateStopped {
		t.Fatalf("stopped 会话的 Agent 输出不应改变状态: P.State = %q", pn.State)
	}
}

// TestEntry1ChainBossTool 入口1 ⑤：条件分流的三个 boss 出口各走各的节点——
// quiet/progress 调 boss 工具回调、不改状态；stop 走「Session Sheet 写 stopped
// → SendAbort」，只发中止、不调 boss 回调。
func TestEntry1ChainBossTool(t *testing.T) {
	cases := []struct {
		eventType string
		extra     map[string]any
		wantBoss  bool
		wantAbort bool
		wantState string
	}{
		{"boss_quiet", map[string]any{"minutes": float64(10)}, true, false, sheet.StateWorking},
		{"boss_stop", nil, false, true, sheet.StateStopped},
		{"boss_progress", map[string]any{"progressPercent": float64(50)}, true, false, sheet.StateWorking},
	}
	for _, tc := range cases {
		t.Run(tc.eventType, func(t *testing.T) {
			sh := newChainSheet(t)
			defer base.SetRuntime(nil)
			bossCalls, abortCalls := 0, 0
			base.SetRuntime(&base.Runtime{
				Sheet: sh,
				Boss: func(eventType, sessionID string, detail map[string]any) (bool, string) {
					bossCalls++
					return true, "ok"
				},
				SendAbort: func(sessionID string) bool {
					abortCalls++
					return true
				},
			})
			base.SetSheet(sh)
			eng := entry1TestEngine(t)
			ev := map[string]any{"sessionID": "P", "eventType": tc.eventType}
			for k, v := range tc.extra {
				ev[k] = v
			}
			if err := eng.Run(ev); err != nil {
				t.Fatalf("Run: %v", err)
			}
			if (bossCalls == 1) != tc.wantBoss {
				t.Fatalf("boss 回调 = %d, wantBoss=%v", bossCalls, tc.wantBoss)
			}
			if (abortCalls == 1) != tc.wantAbort {
				t.Fatalf("SendAbort 回调 = %d, wantAbort=%v", abortCalls, tc.wantAbort)
			}
			pn, _ := sh.Find("P")
			if pn.State != tc.wantState {
				t.Fatalf("P.State = %q, want %q", pn.State, tc.wantState)
			}
		})
	}
}

// TestEntry1ChainUnroutedEvents 五类之外的事件一律不动。
func TestEntry1ChainUnroutedEvents(t *testing.T) {
	sh := newChainSheet(t)
	defer base.SetRuntime(nil)
	base.SetSheet(sh)
	eng := entry1TestEngine(t)
	for _, et := range []string{"error", "session_deleted"} {
		if err := eng.Run(map[string]any{"sessionID": "C1", "eventType": et, "agent": "opencode", "host": "h1"}); err != nil {
			t.Fatalf("%s: %v", et, err)
		}
		n, _ := sh.Find("C1")
		if n.State != sheet.StateWorking {
			t.Fatalf("%s 不应改变状态: C1.State = %q", et, n.State)
		}
	}
}

// entry1TestEngine 构建入口1 画布（与 topologystore 保存的链路同构）。
func entry1TestEngine(t *testing.T) *base.Engine {
	t.Helper()
	eng, err := base.NewEngine([]byte(entry1TestFlow()), NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	return eng
}

// entry1TestFlow 入口1 链路定义：与 web 画布保存的 flow 文档同构。
func entry1TestFlow() string {
	nodes := []map[string]any{
		fnNode("eye", "Eye Event", 0, 0, map[string]string{}),
		fnNode("cls", "Condition", 1, 0, map[string]string{"rules": clsRules()}),
		fnNode("bossq", "Boss Quiet", 2, -3, map[string]string{}),
		fnNode("bossp", "Boss Progress", 2, -2, map[string]string{}),
		fnNode("wstop", "Session Sheet", 2, -1, sheetVals("State;EndAt", "stopped;now")),
		fnNode("abort", "Send Abort", 3, -1, map[string]string{}),
		fnNode("rd3", "Session Sheet", 2, 1, sheetRead()),
		fnNode("const", "Constant", 2, 2, map[string]string{"value": "working;subsession_working"}),
		fnNode("cstop", "Condition", 3, 1, map[string]string{"rules": condJSON("isStopped", "State", "=", "stopped")}),
		fnNode("rdmain", "Session Sheet", 4, 0, sheetRead()),
		fnNode("cchild", "Condition", 5, 0, map[string]string{"rules": condJSON("hasChild", "childSessionIDs", "notEmpty", "")}),
		fnNode("cstate", "Child Check", 6, 0, map[string]string{"field": "State"}),
		fnNode("ccount", "Condition", 7, 0, map[string]string{"rules": condJSON("hasActive", "count", ">", "0")}),
		fnNode("wwork", "Session Sheet", 8, 1, sheetVals("State;LastValidAt;ReminderedCount", "working;now;0")),
		fnNode("wsub", "Session Sheet", 8, -1, sheetVals("State;LastValidAt;ReminderedCount", "subsession_working;now;0")),
	}
	type edge struct {
		ID           string `json:"id"`
		Source       string `json:"source"`
		Target       string `json:"target"`
		SourceHandle string `json:"sourceHandle"`
		TargetHandle string `json:"targetHandle"`
	}
	edges := []edge{
		{"e1", "eye", "cls", "out", "in:data"},
		{"e2a", "cls", "bossq", "out:bossQuiet", "in:data"},
		{"e2b", "cls", "bossp", "out:bossProgress", "in:data"},
		{"e2c", "cls", "wstop", "out:bossStop", "in:data"},
		{"e2d", "wstop", "abort", "out", "in:data"},
		{"e3", "cls", "rd3", "out:agentTextOutput", "in:data"},
		{"e4", "cls", "rdmain", "out:activeEvent", "in:data"},
		{"e5", "rd3", "cstop", "out", "in:data"},
		{"e6", "cstop", "rdmain", "out:other", "in:data"},
		{"e7", "rdmain", "cchild", "out", "in:data"},
		{"e8", "cchild", "cstate", "out:hasChild", "in:data"},
		{"e9", "const", "cstate", "out", "in:states"},
		{"e10", "cchild", "wwork", "out:other", "in:data"},
		{"e11", "cstate", "ccount", "out", "in:data"},
		{"e12", "ccount", "wsub", "out:hasActive", "in:data"},
		{"e13", "ccount", "wwork", "out:other", "in:data"},
	}
	doc, err := json.Marshal(map[string]any{"layoutV": 37, "nodes": nodes, "edges": edges})
	if err != nil {
		return ""
	}
	return string(doc)
}

// flowJSON 把节点/边拼成引擎可解析的 flow 文档。
func flowJSON(nodes []map[string]any, edges any) string {
	doc, err := json.Marshal(map[string]any{"layoutV": 37, "nodes": nodes, "edges": edges})
	if err != nil {
		return ""
	}
	return string(doc)
}

// fnNode 一个 function 节点：引擎视图的最小投影（data.node.name + values）。
func fnNode(id, name string, x, y int, values map[string]string) map[string]any {
	return map[string]any{
		"id":       id,
		"type":     "function",
		"position": map[string]any{"x": x * 360, "y": y * 240},
		"data": map[string]any{
			"node":   map[string]any{"id": id, "name": name},
			"values": values,
		},
	}
}

func sheetRead() map[string]string {
	return map[string]string{"op": "read", "matchFields": "sessionID;agent;host", "writeFields": "", "newValues": ""}
}

func sheetVals(字段, 值 string) map[string]string {
	return map[string]string{"op": "write", "matchFields": "sessionID", "writeFields": 字段, "newValues": 值}
}

func condJSON(name, field, op, value string) string {
	v := ""
	if value != "" {
		v = `,"value":"` + value + `"`
	}
	return `[{"name":"` + name + `","match":"all","conds":[{"field":"` + field + `","op":"` + op + `"` + v + `}]}]`
}

func clsRules() string {
	return `[{"name":"bossQuiet","match":"any","conds":[{"field":"eventType","op":"=","value":"boss_quiet"}]},{"name":"bossProgress","match":"any","conds":[{"field":"eventType","op":"=","value":"boss_progress"}]},{"name":"bossStop","match":"any","conds":[{"field":"eventType","op":"=","value":"boss_stop"}]},{"name":"agentTextOutput","match":"all","conds":[{"field":"eventType","op":"=","value":"agent_text_output"}]},{"name":"activeEvent","match":"any","conds":[{"field":"eventType","op":"=","value":"user_text_input;agent_tool_call"}]}]`
}
