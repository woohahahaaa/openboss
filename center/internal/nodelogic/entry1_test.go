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

// TestEntry1ChainFullFlow 入口1 全链路（真实引擎 + 真实 sheet）：活跃事件
// 只把会话复活成 working——即使有活跃子会话也不再由入口1 即时提升
// subsession_working（提升/退回统一交给入口3 的子会话检查节点）。
func TestEntry1ChainFullFlow(t *testing.T) {
	sh := newChainSheet(t)
	defer base.SetRuntime(nil)
	base.SetSheet(sh)
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "P",
		WriteField: "State", NewValue: "stopped", Mode: "writeThenRead",
	})
	eng := entry1TestEngine(t)

	ev := map[string]any{"sessionID": "P", "eventType": "user_text_input", "agent": "opencode", "host": "h1"}
	if err := eng.Run(ev); err != nil {
		t.Fatalf("Run: %v", err)
	}
	pn, _ := sh.Find("P")
	if pn.State != sheet.StateWorking {
		t.Fatalf("活跃事件应复活为 working（提升交给入口3）: P.State = %q", pn.State)
	}
	c2, _ := sh.Find("C2")
	if c2.State != sheet.StateStopped {
		t.Fatalf("child 记录不应被父事件改写: C2.State = %q", c2.State)
	}

	// 子会话全停后再来活跃事件，仍然只写 working。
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

// TestEntry1ChainBossTool 入口1 ⑤：boss stop 与 progress 100%/0 秒共用停止链
// （清进度 → 子会话判断 → stopped / subsession_working），都不调 boss 回调；
// boss quiet 与有效进度调 boss 回调，有效进度再走子会话判断落状态。
func TestEntry1ChainBossTool(t *testing.T) {
	cases := []struct {
		name      string
		eventType string
		extra     map[string]any
		childless bool
		wantBoss  bool
		wantState string
		wantClear bool
	}{
		{"boss quiet", "boss_quiet", map[string]any{"minutes": float64(10)}, false, true, sheet.StateWorking, false},
		{"boss stop, live child", "boss_stop", nil, false, false, sheet.StateSubsessionWorking, true},
		{"boss stop, no child", "boss_stop", nil, true, false, sheet.StateStopped, true},
		{"progress 50%, live child", "boss_progress", map[string]any{"progressPercent": float64(50), "remainingSeconds": float64(600)}, false, true, sheet.StateSubsessionWorking, false},
		{"progress 50%, no child", "boss_progress", map[string]any{"progressPercent": float64(50), "remainingSeconds": float64(600)}, true, true, sheet.StateWorking, false},
		{"progress 100%, live child", "boss_progress", map[string]any{"progressPercent": float64(100)}, false, false, sheet.StateSubsessionWorking, true},
		{"progress 100%, no child", "boss_progress", map[string]any{"progressPercent": float64(100)}, true, false, sheet.StateStopped, true},
		{"progress 0s, no child", "boss_progress", map[string]any{"remainingSeconds": float64(0)}, true, false, sheet.StateStopped, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			sh := sheet.New(5, nil)
			sh.EnsureNodeForHost("opencode", "h1", "P", nil)
			if !tc.childless {
				sh.EnsureNodeForHost("opencode", "h1", "C1", []string{"P"})
			}
			// 预置进度字段，观察 stop 分支是否清空 / 有效进度是否更新。
			pct, secs := 30, int64(300)
			sh.UpdateProgress("P", &pct, &secs)
			sh.SetProgressRemindedAt("P", 1234)

			bossCalls := 0
			base.SetRuntime(&base.Runtime{
				Sheet: sh,
				Boss: func(eventType, sessionID string, detail map[string]any) (bool, string) {
					bossCalls++
					if eventType == "boss_progress" {
						var p *int
						var r *int64
						if v, ok := detail["progressPercent"].(float64); ok {
							x := int(v)
							p = &x
						}
						if v, ok := detail["remainingSeconds"].(float64); ok {
							x := int64(v)
							r = &x
						}
						sh.UpdateProgress(sessionID, p, r)
					}
					return true, "ok"
				},
			})
			defer base.SetRuntime(nil)
			base.SetSheet(sh)
			eng := entry1TestEngine(t)
			ev := map[string]any{"sessionID": "P", "eventType": tc.eventType, "agent": "opencode", "host": "h1"}
			for k, v := range tc.extra {
				ev[k] = v
			}
			if err := eng.Run(ev); err != nil {
				t.Fatalf("Run: %v", err)
			}
			if (bossCalls == 1) != tc.wantBoss {
				t.Fatalf("boss 回调 = %d, wantBoss=%v", bossCalls, tc.wantBoss)
			}
			pn, _ := sh.Find("P")
			if pn.State != tc.wantState {
				t.Fatalf("P.State = %q, want %q", pn.State, tc.wantState)
			}
			cleared := pn.ProgressReportedAt == 0 && pn.ProgressPercent == nil && pn.RemainingSeconds == nil && pn.ProgressRemindedAt == 0
			if tc.wantClear && !cleared {
				t.Fatalf("stop 分支应清空进度字段: %+v", pn)
			}
			if !tc.wantClear && pn.ProgressReportedAt == 0 {
				t.Fatalf("有效进度/quiet 不应清空进度字段: %+v", pn)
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

// entry1TestFlow 入口1 链路定义：与新版默认画布同构——boss stop 与
// 100%/0 秒共用「清进度 → 子会话判断 → stop/等待」链；有效进度存字段后同样
// 走子会话判断；活跃事件只负责复活成 working（提升/退回统一交给入口3）。
func entry1TestFlow() string {
	nodes := []map[string]any{
		fnNode("eye", "Eye Event", 0, 0, map[string]string{}),
		fnNode("cls", "Condition", 1, 0, map[string]string{"rules": clsRules()}),
		fnNode("bossq", "Boss Quiet", 2, -3, map[string]string{}),
		fnNode("clr", "Clear Progress", 2, -2, map[string]string{}),
		fnNode("scstop", "Subsession Check", 3, -2, map[string]string{}),
		fnNode("cstopchild", "Condition", 4, -2, map[string]string{"rules": condJSON("hasChild", "count", ">", "0")}),
		fnNode("wstopsub", "Session Sheet", 5, -3, sheetVals("State;StateColor", "subsession_working;#4cc157")),
		fnNode("wstop", "Session Sheet", 5, -1, sheetVals("State;EndAt;StateColor", "stopped;now;#f07900")),
		fnNode("cprog", "Condition", 2, -1, map[string]string{"rules": progStopRules()}),
		fnNode("stub", "Session Sheet", 3, -1, map[string]string{"op": "write", "matchFields": "sessionID", "writeFields": "", "newValues": "", "createIfMissing": "true"}),
		fnNode("bossp", "Boss Progress", 4, -1, map[string]string{}),
		fnNode("scvalid", "Subsession Check", 5, -1, map[string]string{}),
		fnNode("cvalid", "Condition", 6, -1, map[string]string{"rules": condJSON("hasChild", "count", ">", "0")}),
		fnNode("wvsub", "Session Sheet", 7, -2, sheetVals("State;StateColor", "subsession_working;#4cc157")),
		fnNode("wvwork", "Session Sheet", 7, 0, sheetVals("State;StateColor", "working;#4cc157")),
		fnNode("rd3", "Session Sheet", 2, 1, sheetRead()),
		fnNode("cstop", "Condition", 3, 1, map[string]string{"rules": condJSON("isStopped", "State", "=", "stopped")}),
		fnNode("rdmain", "Session Sheet", 4, 1, sheetRead()),
		fnNode("cchild", "Condition", 5, 1, map[string]string{"rules": condJSON("hasChild", "childSessionIDs", "notEmpty", "")}),
		fnNode("wwork", "Session Sheet", 6, 1, sheetVals("State;LastValidAt;ReminderedCount", "working;now;0")),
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
		{"e2c", "cls", "clr", "out:bossStop", "in:data"},
		{"e2b", "cls", "cprog", "out:bossProgress", "in:data"},
		{"e2d", "clr", "scstop", "out", "in:data"},
		{"e2e", "scstop", "cstopchild", "out", "in:data"},
		{"e2f", "cstopchild", "wstopsub", "out:hasChild", "in:data"},
		{"e2g", "cstopchild", "wstop", "out:other", "in:data"},
		{"e2h", "cprog", "clr", "out:stop", "in:data"},
		{"e2i", "cprog", "stub", "out:other", "in:data"},
		{"e2j", "stub", "bossp", "out", "in:data"},
		{"e2k", "bossp", "scvalid", "out", "in:data"},
		{"e2l", "scvalid", "cvalid", "out", "in:data"},
		{"e2m", "cvalid", "wvsub", "out:hasChild", "in:data"},
		{"e2n", "cvalid", "wvwork", "out:other", "in:data"},
		{"e3", "cls", "rd3", "out:agentTextOutput", "in:data"},
		{"e4", "cls", "rdmain", "out:activeEvent", "in:data"},
		{"e5", "rd3", "cstop", "out", "in:data"},
		{"e6", "cstop", "rdmain", "out:other", "in:data"},
		{"e7", "rdmain", "cchild", "out", "in:data"},
		{"e8", "cchild", "wwork", "out:hasChild", "in:data"},
		{"e9", "cchild", "wwork", "out:other", "in:data"},
	}
	doc, err := json.Marshal(map[string]any{"layoutV": 52, "nodes": nodes, "edges": edges})
	if err != nil {
		return ""
	}
	return string(doc)
}

// progStopRules 与默认画布 Condition#3 同构：100% 或剩余 0 秒 = stop。
func progStopRules() string {
	return `[{"name":"stop","match":"any","conds":[{"field":"progressPercent","op":">=","value":"100"},{"field":"remainingSeconds","op":"<=","value":"0"}]}]`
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
