package nodelogic

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// TestJsonMergeAddsField：Json Merge 把外接值并进数据包的指定字段；值口为空时
// 原样透传（不覆盖包内已有值）。
func TestJsonMergeAddsField(t *testing.T) {
	out := JsonMerge(map[string]any{"sessionID": "A"}, "State", "working;subsession_working")
	if out["sessionID"] != "A" || out["State"] != "working;subsession_working" {
		t.Fatalf("并字段失败: %#v", out)
	}
	keep := JsonMerge(map[string]any{"State": "stopped"}, "State", "")
	if keep["State"] != "stopped" {
		t.Fatalf("值口为空应原样透传: %#v", keep)
	}
}

// TestSessionSheetReadAllFiltersByPacket：命中所有按筛选字段行（值取自数据包）筛：
// Timer → Json Merge（常量并 State=working）→ 读全表，应只出 working 的两条；
// 旧画布兼容：matchFields 为空时仍按 filterField/filterValues 筛。
func TestSessionSheetReadAllFiltersByPacket(t *testing.T) {
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	defer base.SetRuntime(nil)
	for _, id := range []string{"A", "B", "C"} {
		sh.EnsureNodeForHost("opencode", "h1", id, nil)
	}
	setState := func(id, state string) {
		base.EditSheet(base.SheetOption{Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id, WriteField: "State", NewValue: state, Mode: "writeThenRead"})
	}
	setState("A", "working")
	setState("B", "stopped")
	setState("C", "subsession_working")

	readAll := map[string]string{
		"op": "read", "outputMode": "all", "matchFields": "sessionID;agent;host;State",
		"writeFields": "", "newValues": "",
	}
	nodes := []map[string]any{
		fnNode("t", "Timer", 0, 0, map[string]string{"periodSeconds": "1"}),
		fnNode("cst", "Constant", 1, 1, map[string]string{"value": "working;subsession_working"}),
		fnNode("mg", "Json Merge", 2, 0, map[string]string{"field": "State"}),
		fnNode("rd", "Session Sheet", 3, 0, readAll),
		fnNode("sink", "Sink", 4, 0, map[string]string{}),
	}
	edges := []map[string]any{
		{"id": "e1", "source": "t", "target": "mg", "sourceHandle": "out", "targetHandle": "in:data"},
		{"id": "e2", "source": "cst", "target": "mg", "sourceHandle": "out", "targetHandle": "in:value"},
		{"id": "e3", "source": "mg", "target": "rd", "sourceHandle": "out", "targetHandle": "in:data"},
		{"id": "e4", "source": "rd", "target": "sink", "sourceHandle": "out", "targetHandle": "in:data"},
	}
	var got any
	runner := func(ctx base.NodeContext) (any, error) {
		if ctx.ID == "sink" {
			got = ctx.Packet
			return nil, nil
		}
		return NodeRunner(ctx)
	}
	eng, err := base.NewEngine([]byte(flowJSON(nodes, edges)), runner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.RunPoll(map[string]any{}); err != nil {
		t.Fatalf("RunPoll: %v", err)
	}
	arr, ok := got.([]any)
	if !ok {
		t.Fatalf("命中所有应输出数组，got %#v", got)
	}
	if len(arr) != 2 {
		t.Fatalf("State=working;subsession_working 应命中 2 条，got %d", len(arr))
	}
	ids := map[string]bool{}
	for _, it := range arr {
		m, _ := it.(map[string]any)
		ids[toStr(m["sessionID"])] = true
	}
	if !ids["A"] || !ids["C"] || ids["B"] {
		t.Fatalf("命中集合不对: %v", ids)
	}

	// 旧画布兼容：matchFields 为空 → 仍按 filterField/filterValues 筛。
	nodes[3] = fnNode("rd", "Session Sheet", 3, 0, map[string]string{
		"op": "read", "outputMode": "all", "matchFields": "", "filterField": "State",
		"filterValues": "stopped", "writeFields": "", "newValues": "",
	})
	got = nil
	eng2, err := base.NewEngine([]byte(flowJSON(nodes, edges)), runner)
	if err != nil {
		t.Fatalf("NewEngine2: %v", err)
	}
	if err := eng2.RunPoll(map[string]any{}); err != nil {
		t.Fatalf("RunPoll2: %v", err)
	}
	arr2, _ := got.([]any)
	if len(arr2) != 1 {
		t.Fatalf("旧 filterField/filterValues 应命中 1 条，got %d", len(arr2))
	}
}
