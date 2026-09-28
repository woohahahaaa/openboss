package app

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/topologystore"
)

// legacyBossFlow mirrors the production canvas shape: one Condition node whose
// `bossTool` rule feeds a single legacy BossTool node inside a group.
const legacyBossFlow = `{
  "layoutV": 37,
  "nodes": [
    {"id": "f#EyeEvent", "type": "function", "position": {"x": 0, "y": 0},
     "data": {"node": {"id": "f#EyeEvent", "name": "EyeEvent", "filePath": "f"}, "values": {}}},
    {"id": "f#Condition", "type": "function", "position": {"x": 1, "y": 0},
     "data": {"node": {"id": "f#Condition", "name": "Condition", "filePath": "f"}, "values": {"rules": "[]"}}},
    {"id": "center/internal/nodelogic/executor.go#BossTool", "type": "function", "position": {"x": 2, "y": 100},
     "data": {"node": {"id": "center/internal/nodelogic/executor.go#BossTool", "name": "BossTool", "filePath": "center/internal/nodelogic/executor.go"}, "values": {}, "parent": "group-e1"}},
    {"id": "group-e1", "type": "group", "position": {"x": 0, "y": 0},
     "data": {"title": "入口 1", "children": ["f#EyeEvent", "center/internal/nodelogic/executor.go#BossTool"]}}
  ],
  "edges": [
    {"id": "e1", "source": "f#EyeEvent", "target": "f#Condition", "sourceHandle": "out", "targetHandle": "in:data"},
    {"id": "e2", "source": "f#Condition", "target": "center/internal/nodelogic/executor.go#BossTool", "sourceHandle": "out:bossTool", "targetHandle": "in:data"}
  ]
}`

// TestSplitBossNodesRewritesGraph 迁移把单个 BossTool 节点拆成三个、入边扇出
// 三条、组 children 同步改名，幂等。
func TestSplitBossNodesRewritesGraph(t *testing.T) {
	out, changed := splitBossNodes([]byte(legacyBossFlow))
	if !changed {
		t.Fatal("有 BossTool 节点应触发迁移")
	}

	var doc struct {
		Nodes []struct {
			ID   string `json:"id"`
			Data struct {
				Node struct {
					Name string `json:"name"`
				} `json:"node"`
				Children []string `json:"children"`
			} `json:"data"`
		} `json:"nodes"`
		Edges []struct {
			Source, Target string
		} `json:"edges"`
	}
	if err := json.Unmarshal(out, &doc); err != nil {
		t.Fatalf("迁移结果非法 JSON: %v", err)
	}

	names := map[string]string{}
	for _, n := range doc.Nodes {
		names[n.Data.Node.Name] = n.ID
	}
	if _, ok := names["BossTool"]; ok {
		t.Fatal("迁移后不应再有 BossTool")
	}
	for _, want := range bossSplitNodeNames {
		if names[want] == "" {
			t.Fatalf("缺少拆分节点 %s，nodes=%v", want, names)
		}
	}

	// 一条入边 → 三条，sourceHandle 不变。
	bossEdges := 0
	for _, e := range doc.Edges {
		if e.Source == "f#Condition" && e.Target == names["BossQuiet"] {
			bossEdges++
		}
	}
	if bossEdges != 1 {
		t.Fatalf("BossQuiet 入边 = %d, want 1", bossEdges)
	}
	fanout := 0
	for _, e := range doc.Edges {
		if e.Source == "f#Condition" {
			fanout++
		}
	}
	if fanout != 3 {
		t.Fatalf("boss 扇出边 = %d, want 3", fanout)
	}

	// 组 children 改指新节点。
	var children []string
	for _, n := range doc.Nodes {
		if len(n.Data.Children) > 0 {
			children = n.Data.Children
		}
	}
	for _, want := range bossSplitNodeNames {
		found := false
		for _, c := range children {
			if c == names[want] {
				found = true
			}
		}
		if !found {
			t.Fatalf("组 children 缺少 %s: %v", want, children)
		}
	}

	if _, again := splitBossNodes(out); again {
		t.Fatal("迁移应幂等：第二次不应再改动")
	}
}

// TestMigrateBossNodesNoopWithoutLegacy 没有 BossTool 节点时迁移是 no-op。
func TestMigrateBossNodesNoopWithoutLegacy(t *testing.T) {
	plain := `{"layoutV":37,"nodes":[{"id":"f#EyeEvent","type":"function","data":{"node":{"name":"EyeEvent"}}}],"edges":[]}`
	if _, changed := splitBossNodes([]byte(plain)); changed {
		t.Fatal("无 BossTool 不应改动")
	}
}

// TestMigrateBossNodesPersists 迁移通过 store 落盘，后续读取即已拆分。
func TestMigrateBossNodesPersists(t *testing.T) {
	path := filepath.Join(t.TempDir(), "topology.json")
	st, err := topologystore.LoadFrom(path)
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	st.SetFlow([]byte(legacyBossFlow))
	migrateBossNodes(st, func(string, ...interface{}) {})

	reloaded, err := topologystore.LoadFrom(path)
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	if got := string(reloaded.Flow()); got == "" || strings.Contains(got, `"BossTool"`) {
		t.Fatalf("落盘后仍含 BossTool: %s", got)
	}
}
