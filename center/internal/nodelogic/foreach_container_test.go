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
			"title":      "Foreach 容器",
			"children":   []string{"w"},
			"arrayField": "items",
		},
	}
	nodes := []map[string]any{
		fnNode("t", "Timer", 0, 0, map[string]string{"periodSeconds": "1"}),
		fnNode("rd", "Session Sheet", 1, 0, readAll),
		container,
		fnNode("w", "Session Sheet", 3, 0, map[string]string{
			"op": "write", "matchFields": "sessionID", "writeFields": "StateColor", "newValues": "#00ff00",
		}),
	}
	edges := []map[string]any{
		{"id": "e1", "source": "t", "target": "rd", "sourceHandle": "out", "targetHandle": "in:data"},
		{"id": "e2", "source": "rd", "target": "box", "sourceHandle": "out", "targetHandle": "in:data"},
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
			t.Fatalf("session %s StateColor = %q, want #00ff00（容器内部节点应逐条执行）", id, n.StateColor)
		}
	}
}
