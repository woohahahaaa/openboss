package nodelogic

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// TestForeachContainerRunsInteriorPerItem：Foreach 容器（type=foreach）——数组
// 从容器进入，容器内部的成员按每个元素各跑一遍。这里内部只有一个写节点，
// 它应该对读出来的每一条会话记录各写一次（StateColor=green）。
func TestForeachContainerRunsInteriorPerItem(t *testing.T) {
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	defer base.SetRuntime(nil)

	for _, id := range []string{"A", "B", "C"} {
		sh.EnsureNodeForHost("opencode", "h1", id, nil)
	}

	readAll := map[string]string{
		"op": "read", "outputMode": "all", "filterField": "State", "filterValues": "",
		"matchFields": "sessionID;agent;host", "writeFields": "", "newValues": "",
	}
	container := map[string]any{
		"id":       "box",
		"type":     "foreach",
		"position": map[string]any{"x": 720, "y": 0},
		"data": map[string]any{
			"title":    "Foreach 容器",
			"children": []string{"w"},
		},
	}
	// 内置「等待遍历的数组」端口节点（画布物化出来的；引擎靠它识别数组入口）。
	arrayPort := map[string]any{
		"id":       "port-in-box-1",
		"type":     "group-input",
		"position": map[string]any{"x": 500, "y": 0},
		"data":     map[string]any{"portOf": "box", "dir": "in", "label": "等待遍历的数组", "builtinArray": true},
	}
	nodes := []map[string]any{
		fnNode("t", "Timer", 0, 0, map[string]string{"periodSeconds": "1"}),
		fnNode("rd", "Session Sheet", 1, 0, readAll),
		container,
		arrayPort,
		fnNode("w", "Session Sheet", 3, 0, map[string]string{
			"op": "write", "matchFields": "sessionID", "writeFields": "StateColor", "newValues": "#00ff00",
		}),
	}
	edges := []map[string]any{
		{"id": "e1", "source": "t", "target": "rd", "sourceHandle": "out", "targetHandle": "in:data"},
		// 数组输入走容器「数组输入」端口 slot 的 gin:<portId> 句柄（与编组同套）。
		{"id": "e2", "source": "rd", "target": "box", "sourceHandle": "out", "targetHandle": "gin:port-in-box-1"},
	}

	eng, err := base.NewEngine([]byte(flowJSON(nodes, edges)), NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.RunPoll(map[string]any{}); err != nil {
		t.Fatalf("RunPoll: %v", err)
	}

	for _, id := range []string{"A", "B", "C"} {
		n, ok := sh.Find(id)
		if !ok {
			t.Fatalf("session %s missing", id)
		}
		if n.StateColor != "#00ff00" {
			t.Fatalf("session %s StateColor = %q, want #00ff00（端口 slot 入边也应逐条执行）", id, n.StateColor)
		}
	}
}

// TestForeachContainerRegularInputReachesMember：foreach 的「常规输入口」是
// 变量/常量——外部常量经常规口进入后，要能落到内部成员的外接输入口（aux）。
func TestForeachContainerRegularInputReachesMember(t *testing.T) {
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	defer base.SetRuntime(nil)
	sh.EnsureNodeForHost("opencode", "h1", "A", nil)

	readAll := map[string]string{"op": "read", "outputMode": "all", "filterField": "State", "filterValues": ""}
	container := map[string]any{
		"id": "box", "type": "foreach", "position": map[string]any{"x": 720, "y": 0},
		"data": map[string]any{"title": "box", "children": []string{"chk"}},
	}
	arrayPort := map[string]any{
		"id": "port-in-box-1", "type": "group-input", "position": map[string]any{"x": 500, "y": 0},
		"data": map[string]any{"portOf": "box", "dir": "in", "label": "等待遍历的数组", "builtinArray": true},
	}
	regularPort := map[string]any{
		"id": "port-in-box-2", "type": "group-input", "position": map[string]any{"x": 500, "y": 80},
		"data": map[string]any{"portOf": "box", "dir": "in", "label": "状态清单"},
	}
	nodes := []map[string]any{
		fnNode("t", "Timer", 0, 0, map[string]string{"periodSeconds": "1"}),
		fnNode("rd", "Session Sheet", 1, 0, readAll),
		fnNode("cst", "Constant", 1, 1, map[string]string{"value": "stopped"}),
		container, arrayPort, regularPort,
		fnNode("chk", "Child Check", 4, 0, map[string]string{"field": "State"}),
	}
	edges := []map[string]any{
		{"id": "e1", "source": "t", "target": "rd", "sourceHandle": "out", "targetHandle": "in:data"},
		{"id": "e2", "source": "rd", "target": "box", "sourceHandle": "out", "targetHandle": "gin:port-in-box-1"},
		{"id": "e3", "source": "port-in-box-1", "target": "chk", "sourceHandle": "o", "targetHandle": "in:data"},
		{"id": "e4", "source": "cst", "target": "box", "sourceHandle": "out", "targetHandle": "gin:port-in-box-2"},
		{"id": "e5", "source": "port-in-box-2", "target": "chk", "sourceHandle": "o", "targetHandle": "in:states"},
	}
	var gotStates any
	runner := func(ctx base.NodeContext) (any, error) {
		if ctx.ID == "chk" {
			if m := ctx.Aux["chk"]; m != nil {
				gotStates = m["states"]
			}
			return map[string]any{"count": 0}, nil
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
	m, ok := gotStates.(map[string]any)
	if !ok {
		t.Fatalf("常规输入口的常量应落到成员 aux(in:states)，got %#v", gotStates)
	}
	if m["value"] != "stopped" {
		t.Fatalf("aux states 值 = %v, want stopped", m["value"])
	}
}

// TestForeachContainerAggregatesOutputs：foreach 的输出口是聚合口——每轮成员
// 产出的值收集起来，遍历结束后以数组（每元素 = 每轮的值）一次性发往下游。
func TestForeachContainerAggregatesOutputs(t *testing.T) {
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	defer base.SetRuntime(nil)
	for _, id := range []string{"A", "B", "C"} {
		sh.EnsureNodeForHost("opencode", "h1", id, nil)
	}

	readAll := map[string]string{"op": "read", "outputMode": "all", "filterField": "State", "filterValues": ""}
	container := map[string]any{
		"id": "box", "type": "foreach", "position": map[string]any{"x": 720, "y": 0},
		"data": map[string]any{"title": "box", "children": []string{"ex"}},
	}
	arrayPort := map[string]any{
		"id": "port-in-box-1", "type": "group-input", "position": map[string]any{"x": 500, "y": 0},
		"data": map[string]any{"portOf": "box", "dir": "in", "label": "等待遍历的数组", "builtinArray": true},
	}
	outPort := map[string]any{
		"id": "port-out-box-1", "type": "group-output", "position": map[string]any{"x": 1000, "y": 0},
		"data": map[string]any{"portOf": "box", "dir": "out", "label": "结果"},
	}
	nodes := []map[string]any{
		fnNode("t", "Timer", 0, 0, map[string]string{"periodSeconds": "1"}),
		fnNode("rd", "Session Sheet", 1, 0, readAll),
		container, arrayPort, outPort,
		fnNode("ex", "Extract", 4, 0, map[string]string{"field": "State", "defaultValue": ""}),
		fnNode("sink", "Sink", 6, 0, map[string]string{}),
	}
	edges := []map[string]any{
		{"id": "e1", "source": "t", "target": "rd", "sourceHandle": "out", "targetHandle": "in:data"},
		{"id": "e2", "source": "rd", "target": "box", "sourceHandle": "out", "targetHandle": "gin:port-in-box-1"},
		{"id": "e3", "source": "port-in-box-1", "target": "ex", "sourceHandle": "o", "targetHandle": "in:data"},
		{"id": "e4", "source": "ex", "target": "port-out-box-1", "sourceHandle": "out", "targetHandle": "i"},
		{"id": "e5", "source": "box", "target": "sink", "sourceHandle": "gout:port-out-box-1", "targetHandle": "in:data"},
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
		t.Fatalf("聚合输出应为数组，got %#v", got)
	}
	if len(arr) != 3 {
		t.Fatalf("每轮一个值应聚成 3 元素数组，got %d：%#v", len(arr), arr)
	}
	for i, it := range arr {
		m, _ := it.(map[string]any)
		if m["field"] != "State" {
			t.Fatalf("第 %d 个元素应为 Extract 输出，got %#v", i, it)
		}
	}
}
