package nodelogic

import (
	"encoding/json"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// TestNestedGroupPortsResolve 嵌套编组的端口边迭代解析：
// 「外层编组出口 → 内层编组入口」这种组卡片对组卡片的边，引擎要逐跳解析成
// 成员级直达边（单趟解析会断在半路），事件照常跑完整条链。
func TestNestedGroupPortsResolve(t *testing.T) {
	type edge struct {
		ID           string `json:"id"`
		Source       string `json:"source"`
		Target       string `json:"target"`
		SourceHandle string `json:"sourceHandle"`
		TargetHandle string `json:"targetHandle"`
	}
	group := func(id, title string, kids ...string) map[string]any {
		return map[string]any{
			"id":       id,
			"type":     "group",
			"position": map[string]any{"x": 0, "y": 0},
			"data":     map[string]any{"title": title, "children": kids},
		}
	}
	port := func(id, of, dir string) map[string]any {
		typ := "group-input"
		if dir == "out" {
			typ = "group-output"
		}
		return map[string]any{
			"id":       id,
			"type":     typ,
			"position": map[string]any{"x": 0, "y": 0},
			"data":     map[string]any{"portOf": of, "dir": dir, "label": "data"},
		}
	}
	nodes := []map[string]any{
		fnNode("eye", "Eye Event", 0, 0, map[string]string{}),
		fnNode("cond", "Condition", 1, 0, map[string]string{"rules": condJSON("hit", "eventType", "=", "go")}),
		fnNode("w", "Session Sheet", 2, 0, sheetVals("State;StateColor", "working;#4cc157")),
		group("g1", "外", "cond"),
		group("g2", "内", "w"),
		port("p1", "g1", "in"),
		port("po", "g1", "out"),
		port("p2", "g2", "in"),
	}
	// 前端物化后的形状：eye → 外组 gin:p1 →（内边）cond → 外组 gout:po
	// →（组对组）内组 gin:p2 →（内边）w。
	edges := []edge{
		{"e1", "eye", "g1", "out", "gin:p1"},
		{"e2", "p1", "cond", "o", "in:data"},
		{"e3", "cond", "po", "out:hit", "i"},
		{"e4", "g1", "g2", "gout:po", "gin:p2"},
		{"e5", "p2", "w", "o", "in:data"},
	}
	doc, err := json.Marshal(map[string]any{"layoutV": 1, "nodes": nodes, "edges": edges})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	eng, err := base.NewEngine(doc, NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	base.SetSheet(sh)
	defer base.SetRuntime(nil)
	defer base.SetSheet(nil)
	sh.EnsureNodeForHost("opencode", "h1", "N1", nil)
	if err := eng.Run(map[string]any{"sessionID": "N1", "eventType": "go", "agent": "opencode", "host": "h1"}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	n, _ := sh.Find("N1")
	if n.State != "working" {
		t.Fatalf("嵌套编组端口边未解析到底：State=%q", n.State)
	}
}
