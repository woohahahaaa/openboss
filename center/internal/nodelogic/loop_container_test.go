package nodelogic

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// loopTestFlow 搭一个循环容器：Timer(1) → 容器（数据口）→ 体内 body → 连回容器
// = 下一轮；容器「跳出」口 → sink。body 由自定义 runner 计数并原样透传。
func loopTestFlow(values map[string]string, child string) ([]map[string]any, []map[string]any) {
	container := map[string]any{
		"id": "loop", "type": "foreach", "position": map[string]any{"x": 720, "y": 0},
		"data": map[string]any{"title": "loop", "children": []string{child}, "loopKind": true, "values": values},
	}
	dataPort := map[string]any{
		"id": "port-in-loop-1", "type": "group-input", "position": map[string]any{"x": 500, "y": 0},
		"data": map[string]any{"portOf": "loop", "dir": "in", "label": "数据", "dataPort": true},
	}
	breakPort := map[string]any{
		"id": "port-out-loop-1", "type": "group-output", "position": map[string]any{"x": 1000, "y": 0},
		"data": map[string]any{"portOf": "loop", "dir": "out", "label": "跳出", "breakPort": true},
	}
	nodes := []map[string]any{
		fnNode("t", "Timer", 0, 0, map[string]string{"periodSeconds": "1"}),
		container, dataPort, breakPort,
		fnNode(child, "Body", 3, 0, map[string]string{}),
		fnNode("sink", "Sink", 5, 0, map[string]string{}),
	}
	edges := []map[string]any{
		{"id": "e1", "source": "t", "target": "loop", "sourceHandle": "out", "targetHandle": "gin:port-in-loop-1"},
		{"id": "e2", "source": child, "target": "loop", "sourceHandle": "out", "targetHandle": "in:data"},
		{"id": "e3", "source": "loop", "target": "sink", "sourceHandle": "gout:port-out-loop-1", "targetHandle": "in:data"},
	}
	return nodes, edges
}

// TestLoopContainerFuseStops 循环容器的最大循环保险丝：maxLoops=3 → 体内成员跑
// 3 轮后从「跳出」口把包发给下游。
func TestLoopContainerFuseStops(t *testing.T) {
	base.SetRuntime(&base.Runtime{Sheet: sheet.New(5, nil)})
	defer base.SetRuntime(nil)
	nodes, edges := loopTestFlow(map[string]string{"maxLoops": "3", "breakCondition": ""}, "body")
	calls := 0
	var got any
	runner := func(ctx base.NodeContext) (any, error) {
		switch ctx.ID {
		case "body":
			calls++
			return ctx.Packet, nil
		case "sink":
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
	if calls != 3 {
		t.Fatalf("maxLoops=3 体内成员应跑 3 轮，got %d", calls)
	}
	m, _ := got.(map[string]any)
	if m == nil || toLoopCount(m["loopCount"]) != 3 {
		t.Fatalf("跳出包应带 loopCount=3，got %#v", got)
	}
}

// TestLoopContainerBreakCondition 跳出条件在容器入口判定：体内成员把 stop 置
// true 后，下一轮入口直接跳出（不再跑第 2 轮体）。
func TestLoopContainerBreakCondition(t *testing.T) {
	base.SetRuntime(&base.Runtime{Sheet: sheet.New(5, nil)})
	defer base.SetRuntime(nil)
	nodes, edges := loopTestFlow(map[string]string{"maxLoops": "10", "breakCondition": `{"field":"stop","op":"=","value":"true"}`}, "body")
	calls := 0
	var got any
	runner := func(ctx base.NodeContext) (any, error) {
		switch ctx.ID {
		case "body":
			calls++
			pkt := map[string]any{}
			for k, v := range ctx.Packet.(map[string]any) {
				pkt[k] = v
			}
			// 第 2 轮（loopCount 已为 2）时置 stop。
			if toLoopCount(pkt["loopCount"]) >= 2 {
				pkt["stop"] = true
			}
			return pkt, nil
		case "sink":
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
	if calls != 2 {
		t.Fatalf("stop=true 后应跳出，体内成员只跑 2 轮，got %d", calls)
	}
	m, _ := got.(map[string]any)
	if m == nil || m["stop"] != true {
		t.Fatalf("跳出包应带 stop=true，got %#v", got)
	}
}
