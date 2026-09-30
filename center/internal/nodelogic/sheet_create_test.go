package nodelogic

import (
	"encoding/json"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// newCreateSheet 建一张空活动表并接上 runtime，测试结束自动解绑。
func newCreateSheet(t *testing.T) *sheet.Sheet {
	t.Helper()
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	base.SetSheet(sh)
	t.Cleanup(func() {
		base.SetRuntime(nil)
		base.SetSheet(nil)
	})
	return sh
}

// TestSessionSheetCreateIfMissing：勾选「无记录则新建」后，定位不到记录时按
// 三身份 + parentSessionID 建行，CreateValues 的字段（含 now 宏）落进新行。
func TestSessionSheetCreateIfMissing(t *testing.T) {
	sh := newCreateSheet(t)
	res := SessionSheet(map[string]any{
		"sessionID": "C1", "agent": "opencode", "host": "h1", "parentSessionID": "P1",
	}, "sessionID;agent;host", "write", "", "",
		true, `{"QuietSeconds":"300","LastValidAt":"now"}`)

	if created, _ := res["created"].(bool); !created {
		t.Fatalf("created = false, want true; res=%v", res)
	}
	n, ok := sh.Find("C1")
	if !ok {
		t.Fatal("record not created")
	}
	if n.Agent != "opencode" || n.HostID != "h1" {
		t.Fatalf("identity = %q/%q, want opencode/h1", n.Agent, n.HostID)
	}
	if n.QuietSeconds != 300 || n.LastValidAt == 0 {
		t.Fatalf("create fields = quiet=%d last=%d, want 300/now", n.QuietSeconds, n.LastValidAt)
	}
	if n.Parent == nil || n.Parent.SessionID != "P1" {
		t.Fatalf("parent = %+v, want P1", n.Parent)
	}
	if _, ok := sh.Find("P1"); !ok {
		t.Fatal("direct parent placeholder not materialized")
	}
}

// TestSessionSheetCreateOnlyWhenMissing：写字段留空 + 勾新建 = 只建不改——
// 命中已有记录时一个字段都不动；新建时写入字段照常生效。
func TestSessionSheetCreateOnlyWhenMissing(t *testing.T) {
	sh := newCreateSheet(t)
	sh.UpsertActive("S1", nil, 1000)
	sh.Stop("S1", 2000)

	res := SessionSheet(map[string]any{"sessionID": "S1", "agent": "opencode", "host": "h1"},
		"sessionID", "write", "", "", true, `{"State":"working"}`)
	if created, _ := res["created"].(bool); created {
		t.Fatalf("existing record must not be recreated: %v", res)
	}
	n, _ := sh.Find("S1")
	if n.State != sheet.StateStopped || n.EndAt != 2000 {
		t.Fatalf("existing record touched: state=%q endAt=%d", n.State, n.EndAt)
	}

	// 新建时写入字段照常生效（boss_stop 型：不存在就建成 stopped）。
	if _, ok := sh.Find("S2"); ok {
		t.Fatal("precondition: S2 must not exist")
	}
	SessionSheet(map[string]any{"sessionID": "S2", "agent": "opencode", "host": "h1"},
		"sessionID;agent;host", "write", "State;EndAt", "stopped;now", true, "")
	n2, ok := sh.Find("S2")
	if !ok {
		t.Fatal("S2 not created")
	}
	if n2.State != sheet.StateStopped || n2.EndAt == 0 {
		t.Fatalf("created write not applied: state=%q endAt=%d", n2.State, n2.EndAt)
	}
}

// TestSessionSheetCreateCarriesIdentityWhenMatchIsSessionIDOnly：matchFields
// 只配 sessionID 时（例如 boss 前置的只建不改节点），建行仍从事件包取
// agent/host 一起写入——否则建出来的行进不了 agent 分组、列表里看不到。
func TestSessionSheetCreateCarriesIdentityWhenMatchIsSessionIDOnly(t *testing.T) {
	sh := newCreateSheet(t)
	SessionSheet(map[string]any{"sessionID": "B1", "agent": "opencode", "host": "h1"},
		"sessionID", "write", "", "", true, "")
	n, ok := sh.Find("B1")
	if !ok {
		t.Fatal("B1 not created")
	}
	if n.Agent != "opencode" || n.HostID != "h1" {
		t.Fatalf("identity = %q/%q, want opencode/h1", n.Agent, n.HostID)
	}
}

// TestSessionSheetReadPassesUpstreamPacket：读节点输出透传上游包（事件字段
// 穿过多级读节点），记录里的非空字段覆盖同名键。
func TestSessionSheetReadPassesUpstreamPacket(t *testing.T) {
	sh := newCreateSheet(t)
	sh.UpsertActive("S1", nil, 1000)

	out := SessionSheet(map[string]any{
		"sessionID": "S1", "agent": "opencode", "host": "h1",
		"eventType": "agent_text_output", "parentSessionID": "P1",
	}, "sessionID", "read", "", "", false, "")
	if out["eventType"] != "agent_text_output" || out["parentSessionID"] != "P1" {
		t.Fatalf("upstream fields lost: %v", out)
	}
	if out["State"] != sheet.StateWorking {
		t.Fatalf("record field missing: State=%v", out["State"])
	}
}

// TestSessionSheetReadOverridesStaleUpstreamFields 记录字段覆盖上游同名键：
// 读后写循环里，旧包里的 NotFoundStreak 不能盖住刚读到的值。
func TestSessionSheetReadOverridesStaleUpstreamFields(t *testing.T) {
	sh := newCreateSheet(t)
	sh.UpsertActive("S1", nil, 1000)
	for i := 0; i < 5; i++ {
		sh.IncReminderedCount("S1")
	}
	out := SessionSheet(map[string]any{"sessionID": "S1", "ReminderedCount": float64(0)},
		"sessionID", "read", "", "", false, "")
	if out["ReminderedCount"] != 5 {
		t.Fatalf("stale upstream value won: ReminderedCount=%v", out["ReminderedCount"])
	}
}

// TestJSONNode：JSON 节点输出原文 value + 解析后的 values；坏 JSON 只有 value。
func TestJSONNode(t *testing.T) {
	out := JSONNode(`{"State":"working","QuietSeconds":"120"}`)
	if out["value"] != `{"State":"working","QuietSeconds":"120"}` {
		t.Fatalf("value = %v", out["value"])
	}
	vals, _ := out["values"].(map[string]any)
	if vals["State"] != "working" || vals["QuietSeconds"] != "120" {
		t.Fatalf("values = %v", vals)
	}
	if _, ok := JSONNode("not json")["values"]; ok {
		t.Fatal("invalid JSON must not produce values")
	}
}

// TestSessionSheetCreateFromJSONNodeChain：JSON 节点在入口前求值，经
// in:createValues 外接输入口把新建字段送进 Session Sheet 写节点。
func TestSessionSheetCreateFromJSONNodeChain(t *testing.T) {
	sh := newCreateSheet(t)
	doc, err := json.Marshal(map[string]any{
		"layoutV": 1,
		"nodes": []any{
			map[string]any{"id": "eye", "type": "function", "data": map[string]any{"node": map[string]any{"id": "eye", "name": "Eye Event"}, "values": map[string]any{}}},
			map[string]any{"id": "js", "type": "function", "data": map[string]any{"node": map[string]any{"id": "js", "name": "JSON"}, "values": map[string]any{"value": `{"QuietSeconds":"120"}`}}},
			map[string]any{"id": "w", "type": "function", "data": map[string]any{"node": map[string]any{"id": "w", "name": "Session Sheet"}, "values": map[string]any{
				"op": "write", "matchFields": "sessionID;agent;host", "writeFields": "", "newValues": "", "createIfMissing": "true",
			}}},
		},
		"edges": []any{
			map[string]any{"id": "e1", "source": "eye", "target": "w", "sourceHandle": "out", "targetHandle": "in:data"},
			map[string]any{"id": "e2", "source": "js", "target": "w", "sourceHandle": "out", "targetHandle": "in:createValues"},
		},
	})
	if err != nil {
		t.Fatalf("marshal flow: %v", err)
	}
	eng, err := base.NewEngine(doc, NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.Run(map[string]any{"sessionID": "N1", "agent": "opencode", "host": "h1", "parentSessionID": "P1"}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	n, ok := sh.Find("N1")
	if !ok {
		t.Fatal("N1 not created by the chain")
	}
	if n.QuietSeconds != 120 {
		t.Fatalf("QuietSeconds = %d, want 120 (from JSON node)", n.QuietSeconds)
	}
	if n.Parent == nil || n.Parent.SessionID != "P1" {
		t.Fatalf("parent = %+v, want P1", n.Parent)
	}
}
