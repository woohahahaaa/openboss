package nodelogic

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// TestEngineRejectsCycle：非法自循环链路直接拒绝构建、不上链执行（与前端
// 标红同一口径）；去掉回边后同一画布可正常构建。
func TestEngineRejectsCycle(t *testing.T) {
	type edge struct {
		ID           string `json:"id"`
		Source       string `json:"source"`
		Target       string `json:"target"`
		SourceHandle string `json:"sourceHandle"`
		TargetHandle string `json:"targetHandle"`
	}
	nodes := []map[string]any{
		fnNode("a", "Condition", 0, 0, map[string]string{"rules": condJSON("hit", "x", "=", "1")}),
		fnNode("b", "Condition", 1, 0, map[string]string{"rules": condJSON("hit", "x", "=", "1")}),
	}
	cyclic := []edge{
		{"e1", "a", "b", "out:hit", "in:data"},
		{"e2", "b", "a", "out:hit", "in:data"},
	}
	doc, _ := json.Marshal(map[string]any{"layoutV": 1, "nodes": nodes, "edges": cyclic})
	if _, err := base.NewEngine(doc, NodeRunner); err == nil {
		t.Fatal("带环画布应被拒绝构建")
	} else if !strings.Contains(err.Error(), "自循环") {
		t.Fatalf("错误信息应说明自循环：%v", err)
	}
	acyclic := []edge{{"e1", "a", "b", "out:hit", "in:data"}}
	doc2, _ := json.Marshal(map[string]any{"layoutV": 1, "nodes": nodes, "edges": acyclic})
	if _, err := base.NewEngine(doc2, NodeRunner); err != nil {
		t.Fatalf("无环画布应能构建：%v", err)
	}
}
