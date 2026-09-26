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
	if _, ok := sh.Find("C2"); !ok {
		t.Fatal("C2 应已入表")
	}
	// C2 置 stopped，模拟「子会话不在干活」。
	rec := base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "C2",
		WriteField: "State", NewValue: "stopped", Mode: "先写后读",
	})
	if r, _ := rec["记录"].(map[string]any); r == nil || r["State"] != "stopped" {
		t.Fatalf("C2 置 stopped 失败: %v", rec["记录"])
	}
	return sh
}

// Test逐个处理CarriesUpstreamSnapshot 逐项包带「上游」快照：downstream 覆写
// 包字段后仍能按 上游.sessionID 回溯父会话 ID。
func Test逐个处理CarriesUpstreamSnapshot(t *testing.T) {
	out := 逐个处理(map[string]any{"sessionID": "P", "eventType": "user_text_input"}, "childSessionIDs")
	up, ok := out["上游"].(map[string]any)
	if !ok {
		t.Fatalf("上游应 为 map，got %T", out["上游"])
	}
	if up["sessionID"] != "P" {
		t.Fatalf("上游.sessionID = %v, want P", up["sessionID"])
	}
	if _, dup := up["数组"]; dup {
		t.Fatal("上游快照不应包含 逐个处理 自己的输出键（应为输入包）")
	}
}

// TestSessionSheetPreservesUpstreamFields Session Sheet 输出保留上游字段，
// 自身键（sessionID/State/…）以本次读写结果覆盖。
func TestSessionSheetPreservesUpstreamFields(t *testing.T) {
	sh := newChainSheet(t)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	defer base.SetRuntime(nil)

	out := SessionSheet(
		map[string]any{"sessionID": "C1", "项": "C1", "上游": map[string]any{"sessionID": "P"}, "State": "旧包残留"},
		"项", "读取", "", "",
	)
	if out["sessionID"] != "C1" {
		t.Fatalf("sessionID = %v, want C1（自身键覆盖）", out["sessionID"])
	}
	if out["State"] != "working" {
		t.Fatalf("State = %v, want working（读 C1 真实记录）", out["State"])
	}
	if out["项"] != "C1" {
		t.Fatalf("项 = %v, want C1（上游字段保留）", out["项"])
	}
	if up, ok := out["上游"].(map[string]any); !ok || up["sessionID"] != "P" {
		t.Fatalf("上游 应保留: %v", out["上游"])
	}
}

// TestLocateFromArbitraryFields 匹配字段支持任意字段定位：项 与点路径
// 上游.sessionID 都应解析成 sessionID 定位键。
func TestLocateFromArbitraryFields(t *testing.T) {
	pkt := map[string]any{"sessionID": "P", "项": "C1", "上游": map[string]any{"sessionID": "P"}}
	locate, sid := locateFrom(pkt, "项")
	if sid != "C1" || locate["sessionID"] != "C1" {
		t.Fatalf("项 定位: sid=%q locate=%v, want C1", sid, locate)
	}
	locate, sid = locateFrom(pkt, "上游.sessionID")
	if sid != "P" || locate["sessionID"] != "P" {
		t.Fatalf("上游.sessionID 定位: sid=%q locate=%v, want P", sid, locate)
	}
	// 字段缺失 → 不参与定位（不退化成通配锁死成空串也由调用方兜底）。
	locate, sid = locateFrom(map[string]any{}, "项")
	if sid != "" || len(locate) != 0 {
		t.Fatalf("缺字段: sid=%q locate=%v, want 空", sid, locate)
	}
}

// Test条件判断ArrayEmptiness 为空/非空 按原始值判断数组字段。
func Test条件判断ArrayEmptiness(t *testing.T) {
	规则 := `[{"name":"有child","match":"all","conds":[{"field":"childSessionIDs","op":"非空","value":""}]}]`
	hit := 条件判断(map[string]any{"childSessionIDs": []string{"C1"}}, 规则)
	if hit["命中"] != "有child" {
		t.Fatalf("非空数组应命中 有child, got %v", hit["命中"])
	}
	miss := 条件判断(map[string]any{"childSessionIDs": []string{}}, 规则)
	if miss["命中"] != "其他" {
		t.Fatalf("空数组应走 其他, got %v", miss["命中"])
	}
}

// TestEntry1ChainFullFlow 入口1 全链路（真实引擎 + 真实 sheet）：
// 用户输入 → 分类 → 查会话 → 有 child → 先写 working → 逐项查 child →
// 任一 child 在干活 → 父改 subsession_working；全不在干活 → 保持 working。
func TestEntry1ChainFullFlow(t *testing.T) {
	sh := newChainSheet(t)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	defer base.SetRuntime(nil)

	eng := entry1TestEngine(t)
	// ① 用户输入文字。
	if err := eng.Run(map[string]any{"sessionID": "P", "eventType": "user_text_input", "agent": "opencode", "host": "h1"}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	pn, _ := sh.Find("P")
	if pn.State != sheet.StateSubsessionWorking {
		t.Fatalf("有在干活的 child: P.State = %q, want subsession_working", pn.State)
	}

	// 两个 child 都停 → 父保持 working。先把 P 重置回 stopped 再跑，
	// 验证「有 child 分支先写 working」的兜底。
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "P",
		WriteField: "State", NewValue: "stopped", Mode: "先写后读",
	})
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "C1",
		WriteField: "State", NewValue: "stopped", Mode: "先写后读",
	})
	if err := eng.Run(map[string]any{"sessionID": "P", "eventType": "user_text_input", "agent": "opencode", "host": "h1"}); err != nil {
		t.Fatalf("Run2: %v", err)
	}
	pn, _ = sh.Find("P")
	if pn.State != sheet.StateWorking {
		t.Fatalf("child 全停: P.State = %q, want working", pn.State)
	}
	c1, _ := sh.Find("C1")
	if c1.State != sheet.StateStopped {
		t.Fatalf("child 记录不应被父事件改写: C1.State = %q", c1.State)
	}
}

// TestEntry1ChainAgentTextStopped 入口1 ③：Agent 输出文字且当前 stopped →
// 不做任何改变。
func TestEntry1ChainAgentTextStopped(t *testing.T) {
	sh := newChainSheet(t)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	defer base.SetRuntime(nil)
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "P",
		WriteField: "State", NewValue: "stopped", Mode: "先写后读",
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

// TestEntry1ChainBossTool 入口1 ⑤：boss 工具事件直连 调用boss工具（不查表、
// 不改状态），并把调用参数透传给 runtime.Boss。
func TestEntry1ChainBossTool(t *testing.T) {
	sh := newChainSheet(t)
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "P",
		WriteField: "State", NewValue: "stopped", Mode: "先写后读",
	})
	var gotEventType, gotSessionID string
	var gotDetail map[string]any
	base.SetRuntime(&base.Runtime{
		Sheet: sh,
		Boss: func(eventType, sessionID string, detail map[string]any) (bool, string) {
			gotEventType, gotSessionID, gotDetail = eventType, sessionID, detail
			return true, "ok"
		},
	})
	defer base.SetRuntime(nil)
	eng := entry1TestEngine(t)
	if err := eng.Run(map[string]any{"sessionID": "P", "eventType": "boss_quiet", "minutes": float64(10)}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if gotEventType != "boss_quiet" || gotSessionID != "P" {
		t.Fatalf("boss 回调参数 = %s/%s, want boss_quiet/P", gotEventType, gotSessionID)
	}
	if m, _ := gotDetail["minutes"].(float64); m != 10 {
		t.Fatalf("boss 回调 minutes = %v, want 10", gotDetail["minutes"])
	}
	pn, _ := sh.Find("P")
	if pn.State != sheet.StateStopped {
		t.Fatalf("boss 工具路径不应改状态: P.State = %q, want stopped", pn.State)
	}
}

// entry1TestEngine 构建入口1 画布（与 topologystore 保存的链路同构）。
func entry1TestEngine(t *testing.T) *base.Engine {
	t.Helper()
	flow := entry1TestFlow()
	eng, err := base.NewEngine([]byte(flow), NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	return eng
}

// entry1TestFlow 入口1 链路定义：与 web 画布保存的 flow 文档同构（节点名/
// 配置值一致），拓扑细节以这份为准同步到 topologystore。
func entry1TestFlow() string {
	nodes := []map[string]any{
		fnNode("eye", "EYE活动", 0, 0, map[string]string{}),
		fnNode("cls", "条件判断", 1, 0, map[string]string{"规则": clsRules()}),
		fnNode("boss", "调用boss工具", 2, 0, map[string]string{}),
		fnNode("werr", "Session Sheet", 2, 1, sheetVals("sessionID;agent;host", "State", "error")),
		fnNode("wdel", "Session Sheet", 2, 2, sheetVals("sessionID;agent;host", "State", "deleted")),
		fnNode("rd3", "Session Sheet", 2, 3, sheetRead("sessionID;agent;host")),
		fnNode("cstop", "条件判断", 3, 3, map[string]string{"规则": condJSON("是stopped", "all", "State", "=", "stopped")}),
		fnNode("rdmain", "Session Sheet", 4, 0, sheetRead("sessionID;agent;host")),
		fnNode("cchild", "条件判断", 5, 0, map[string]string{"规则": condJSON("有child", "all", "childSessionIDs", "非空", "")}),
		fnNode("wwork1", "Session Sheet", 6, 0, sheetVals("sessionID;agent;host", "State;LastValidAt;ReminderedCount", "working;now;0")),
		fnNode("wwork2", "Session Sheet", 6, 1, sheetVals("sessionID;agent;host", "State;LastValidAt;ReminderedCount", "working;now;0")),
		fnNode("fe", "逐个处理", 7, 1, map[string]string{"数组字段": "childSessionIDs"}),
		fnNode("rdchild", "Session Sheet", 8, 1, sheetRead("项")),
		fnNode("ccwork", "条件判断", 9, 1, map[string]string{"规则": condJSON("在干活", "any", "State", "=", "working;subsession_working")}),
		fnNode("wsub", "Session Sheet", 10, 1, sheetVals("上游.sessionID", "State;LastValidAt", "subsession_working;now")),
	}
	type edge struct {
		ID           string `json:"id"`
		Source       string `json:"source"`
		Target       string `json:"target"`
		SourceHandle string `json:"sourceHandle"`
		TargetHandle string `json:"targetHandle"`
	}
	edges := []edge{
		{"e1", "eye", "cls", "out", "in:数据"},
		{"e2", "cls", "boss", "out:boss工具", "in:数据"},
		{"e3", "cls", "werr", "out:出错", "in:数据"},
		{"e4", "cls", "wdel", "out:会话删除", "in:数据"},
		{"e5", "cls", "rd3", "out:Agent输出文字", "in:数据"},
		{"e6", "cls", "rdmain", "out:其他", "in:数据"},
		{"e7", "rd3", "cstop", "out", "in:数据"},
		{"e8", "cstop", "rdmain", "out:其他", "in:数据"},
		{"e9", "rdmain", "cchild", "out", "in:数据"},
		{"e10", "cchild", "wwork1", "out:其他", "in:数据"},
		{"e11", "cchild", "wwork2", "out:有child", "in:数据"},
		{"e12", "wwork2", "fe", "out", "in:数据"},
		{"e13", "fe", "rdchild", "out:逐项", "in:数据"},
		{"e14", "rdchild", "ccwork", "out", "in:数据"},
		{"e15", "ccwork", "wsub", "out:在干活", "in:数据"},
	}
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

func sheetRead(匹配 string) map[string]string {
	return map[string]string{"操作": "读取", "匹配字段": 匹配, "写入字段": "", "新值": ""}
}

func sheetVals(匹配, 字段, 值 string) map[string]string {
	return map[string]string{"操作": "写入", "匹配字段": 匹配, "写入字段": 字段, "新值": 值}
}

func condJSON(name, match, field, op, value string) string {
	v := value
	if v != "" {
		v = `,"value":"` + v + `"`
	}
	return `[{"name":"` + name + `","match":"` + match + `","conds":[{"field":"` + field + `","op":"` + op + `"` + v + `}]}]`
}

func clsRules() string {
	return `[{"name":"boss工具","match":"any","conds":[{"field":"eventType","op":"=","value":"boss_quiet;boss_stop;boss_progress;session_stop;session_abort"}]},{"name":"出错","match":"all","conds":[{"field":"eventType","op":"=","value":"error"}]},{"name":"会话删除","match":"all","conds":[{"field":"eventType","op":"=","value":"session_deleted"}]},{"name":"Agent输出文字","match":"all","conds":[{"field":"eventType","op":"=","value":"agent_text_output"}]}]`
}
