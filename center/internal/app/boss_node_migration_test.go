package app

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/topologystore"
)

// legacyBossFlow mirrors the production canvas shape: one Condition node whose
// combined `bossTool` rule feeds a single legacy BossTool node inside a group.
const legacyBossFlow = `{
  "layoutV": 37,
  "nodes": [
    {"id": "f#EyeEvent", "type": "function", "position": {"x": 0, "y": 0},
     "data": {"node": {"id": "f#EyeEvent", "name": "EyeEvent", "filePath": "f"}, "values": {}}},
    {"id": "center/internal/nodelogic/condition.go#Condition", "type": "function", "position": {"x": 1, "y": 0},
     "data": {"node": {"id": "center/internal/nodelogic/condition.go#Condition", "name": "Condition", "filePath": "center/internal/nodelogic/condition.go"},
              "values": {"rules": "[{\"name\":\"bossTool\",\"match\":\"any\",\"conds\":[{\"field\":\"eventType\",\"op\":\"=\",\"value\":\"boss_quiet;boss_stop;boss_progress\"}]},{\"name\":\"agentTextOutput\",\"match\":\"all\",\"conds\":[{\"field\":\"eventType\",\"op\":\"=\",\"value\":\"agent_text_output\"}]}]"}}},
    {"id": "center/internal/nodelogic/executor.go#BossTool", "type": "function", "position": {"x": 2, "y": 100},
     "data": {"node": {"id": "center/internal/nodelogic/executor.go#BossTool", "name": "BossTool", "filePath": "center/internal/nodelogic/executor.go"}, "values": {}, "parent": "group-e1"}},
    {"id": "group-e1", "type": "group", "position": {"x": 0, "y": 0},
     "data": {"title": "入口 1", "children": ["center/internal/nodelogic/executor.go#BossTool", "center/internal/nodelogic/condition.go#Condition"]}}
  ],
  "edges": [
    {"id": "e1", "source": "f#EyeEvent", "target": "center/internal/nodelogic/condition.go#Condition", "sourceHandle": "out", "targetHandle": "in:data"},
    {"id": "e2", "source": "center/internal/nodelogic/condition.go#Condition", "target": "center/internal/nodelogic/executor.go#BossTool", "sourceHandle": "out:bossTool", "targetHandle": "in:data"}
  ]
}`

type migratedNode struct {
	ID   string `json:"id"`
	Data struct {
		Node struct {
			Name string `json:"name"`
		} `json:"node"`
		Values   map[string]string `json:"values"`
		Children []string          `json:"children"`
	} `json:"data"`
}

type migratedEdge struct {
	Source       string `json:"source"`
	Target       string `json:"target"`
	SourceHandle string `json:"sourceHandle"`
	TargetHandle string `json:"targetHandle"`
}

type migratedDoc struct {
	Nodes []migratedNode `json:"nodes"`
	Edges []migratedEdge `json:"edges"`
}

func (d migratedDoc) idByName(name string) string {
	for _, n := range d.Nodes {
		if n.Data.Node.Name == name {
			return n.ID
		}
	}
	return ""
}

// TestSplitBossNodesRewritesGraph 迁移拆出三个条件出口，并接好 quiet/progress/
// stop 三条路；组 children 同步改名；幂等。
func TestSplitBossNodesRewritesGraph(t *testing.T) {
	out, changed := splitBossNodes([]byte(legacyBossFlow))
	if !changed {
		t.Fatal("有 BossTool 节点应触发迁移")
	}
	var doc migratedDoc
	if err := json.Unmarshal(out, &doc); err != nil {
		t.Fatalf("迁移结果非法 JSON: %v", err)
	}

	if doc.idByName("BossTool") != "" || doc.idByName("BossStop") != "" {
		t.Fatal("迁移后不应再有 BossTool / BossStop")
	}
	quiet := doc.idByName("Boss Quiet")
	progress := doc.idByName("Boss Progress")
	sheet := doc.idByName("Session Sheet")
	if quiet == "" || progress == "" || sheet == "" {
		t.Fatalf("缺少新节点 quiet=%q progress=%q sheet=%q", quiet, progress, sheet)
	}
	if abort := doc.idByName("Send Abort"); abort != "" {
		t.Fatalf("Center 不再有发送中止节点，迁移不应重建: %q", abort)
	}

	// 上游条件规则拆成三条出口。
	condID := doc.idByName("Condition")
	var condRules string
	for _, n := range doc.Nodes {
		if n.ID == condID {
			condRules = n.Data.Values["rules"]
		}
	}
	for _, want := range []string{"bossQuiet", "bossStop", "bossProgress", "agentTextOutput"} {
		if !strings.Contains(condRules, want) {
			t.Fatalf("条件规则缺少 %s: %s", want, condRules)
		}
	}
	if strings.Contains(condRules, "bossTool") {
		t.Fatalf("条件规则仍含合并的 bossTool: %s", condRules)
	}

	// 三条出口各接各的节点；stop 只落 Session Sheet，没有下游中止。
	edgeTo := func(handle string) string {
		for _, e := range doc.Edges {
			if e.Source == condID && e.SourceHandle == handle {
				return e.Target
			}
		}
		return ""
	}
	if got := edgeTo("out:bossQuiet"); got != quiet {
		t.Fatalf("out:bossQuiet → %q, want %q", got, quiet)
	}
	if got := edgeTo("out:bossProgress"); got != progress {
		t.Fatalf("out:bossProgress → %q, want %q", got, progress)
	}
	if got := edgeTo("out:bossStop"); got != sheet {
		t.Fatalf("out:bossStop → %q, want %q", got, sheet)
	}
	for _, e := range doc.Edges {
		if e.Source == sheet {
			t.Fatalf("Session Sheet 不应再有下游（发送中止已移除）: → %q", e.Target)
		}
	}

	// 组 children：旧 BossTool 出、新节点进。
	var children []string
	for _, n := range doc.Nodes {
		if len(n.Data.Children) > 0 {
			children = n.Data.Children
		}
	}
	for _, want := range []string{quiet, progress, sheet} {
		found := false
		for _, c := range children {
			if c == want {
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

// TestSplitBossNodesNoRuleNoop 没有可拆分的 boss 条件规则时不动画布（节点保留，
// 引擎侧的 BossTool/BossStop 兼容分派仍能执行）。
func TestSplitBossNodesNoRuleNoop(t *testing.T) {
	flow := `{"layoutV":37,"nodes":[{"id":"e#BossTool","type":"function","data":{"node":{"name":"BossTool"}}}],"edges":[]}`
	if _, changed := splitBossNodes([]byte(flow)); changed {
		t.Fatal("无条件规则不应改动")
	}
}

// TestStripSendAbortNodes 已迁移过的画布（含历史「发送中止」节点）在启动时被
// 摘掉：节点、相关边、编组 children 一并清理；幂等；其它节点/边不动。
func TestStripSendAbortNodes(t *testing.T) {
	flow := []byte(`{"layoutV":50,"nodes":[
		{"id":"f#EyeEvent","type":"function","data":{"node":{"name":"Eye Event"},"values":{}}},
		{"id":"center/internal/nodelogic/datatable.go#SessionSheet","type":"function","data":{"node":{"name":"Session Sheet"},"values":{}}},
		{"id":"center/internal/nodelogic/executor.go#SendAbort","type":"function","data":{"node":{"name":"Send Abort"},"values":{}}},
		{"id":"g1","type":"group","data":{"title":"入口 1","children":["center/internal/nodelogic/executor.go#SendAbort","f#EyeEvent"]}}
	],"edges":[
		{"id":"e1","source":"f#EyeEvent","target":"center/internal/nodelogic/datatable.go#SessionSheet","sourceHandle":"out","targetHandle":"in:data"},
		{"id":"e2","source":"center/internal/nodelogic/datatable.go#SessionSheet","target":"center/internal/nodelogic/executor.go#SendAbort","sourceHandle":"out","targetHandle":"in:data"}
	]}`)
	out, changed := stripSendAbortNodes(flow)
	if !changed {
		t.Fatal("含 Send Abort 节点的画布应触发清理")
	}
	var doc migratedDoc
	if err := json.Unmarshal(out, &doc); err != nil {
		t.Fatalf("清理结果非法 JSON: %v", err)
	}
	if doc.idByName("Send Abort") != "" || doc.idByName("SendAbort") != "" {
		t.Fatal("Send Abort 节点应被移除")
	}
	if len(doc.Edges) != 1 || doc.Edges[0].Source != "f#EyeEvent" {
		t.Fatalf("只应保留无关边: %+v", doc.Edges)
	}
	var children []string
	for _, n := range doc.Nodes {
		if len(n.Data.Children) > 0 {
			children = n.Data.Children
		}
	}
	for _, c := range children {
		if strings.Contains(c, "SendAbort") {
			t.Fatalf("编组 children 仍含已删除节点: %v", children)
		}
	}
	if _, again := stripSendAbortNodes(out); again {
		t.Fatal("二次清理应幂等")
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

// TestFixEntry2Values pins the entry-2 value migration: the poll filter gains
// deleted;archived, the ok-revive write switches to working;0;0, the entry-1
// constant is untouched, and a second run is a no-op.
func TestFixEntry2Values(t *testing.T) {
	flow := []byte(`{"layoutV":37,"nodes":[
		{"id":"c1","type":"function","data":{"node":{"name":"Constant"},"values":{"value":"` + legacyPollFilter + `"}}},
		{"id":"r","type":"function","data":{"node":{"name":"Session Sheet"},"values":{"writeFields":"` + reviveWriteFields + `","newValues":"` + legacyReviveValues + `"}}},
		{"id":"c0","type":"function","data":{"node":{"name":"Constant"},"values":{"value":"working;subsession_working"}}}
	]}`)
	out, changed := fixEntry2Values(flow)
	if !changed {
		t.Fatal("expected a change")
	}
	if _, again := fixEntry2Values(out); again {
		t.Fatal("second run must be a no-op (idempotent)")
	}
	var doc map[string]any
	if err := json.Unmarshal(out, &doc); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	values := map[string]map[string]any{}
	for _, raw := range doc["nodes"].([]any) {
		n := raw.(map[string]any)
		values[n["id"].(string)] = n["data"].(map[string]any)["values"].(map[string]any)
	}
	if got := values["c1"]["value"]; got != pollFilterWithTerm {
		t.Fatalf("poll filter = %v, want %q", got, pollFilterWithTerm)
	}
	if got := values["c0"]["value"]; got != "working;subsession_working" {
		t.Fatalf("entry-1 constant must stay untouched, got %v", got)
	}
	if got := values["r"]["newValues"]; got != reviveValues {
		t.Fatalf("revive newValues = %v, want %q", got, reviveValues)
	}
}

// TestMigrateStateToken：把退役的状态值 error 折成 system_error（Condition 的
// State 清单、Constant 的清单/写入值、旧式逐字段写入），但不碰查询结果
// item.result = error。
func TestMigrateStateToken(t *testing.T) {
	flow := []byte(`{
  "layoutV": 79,
  "nodes": [
    {"id": "c#Cond", "type": "function", "position": {"x": 0, "y": 0},
     "data": {"node": {"id": "c#Cond", "name": "Condition"}, "values": {
       "rules": "[{\"name\":\"faultState\",\"match\":\"any\",\"conds\":[{\"field\":\"State\",\"op\":\"=\",\"value\":\"error;sick\"}]},{\"name\":\"queryError\",\"match\":\"all\",\"conds\":[{\"field\":\"item.result\",\"op\":\"=\",\"value\":\"error\"}]}]"}}},
    {"id": "k#List", "type": "function", "position": {"x": 1, "y": 0},
     "data": {"node": {"id": "k#List", "name": "Constant"}, "values": {"value": "working;stopped;error;sick"}}},
    {"id": "k#Write", "type": "function", "position": {"x": 2, "y": 0},
     "data": {"node": {"id": "k#Write", "name": "Constant"}, "values": {"valueType": "json", "value": "{\"State\":\"error\",\"StateColor\":\"#868686\"}"}}},
    {"id": "s#Legacy", "type": "function", "position": {"x": 3, "y": 0},
     "data": {"node": {"id": "s#Legacy", "name": "Session Sheet"}, "values": {"writeFields": "State;EndAt", "newValues": "error;now"}}}
  ],
  "edges": []
}`)
	out, changed := migrateStateToken(flow)
	if !changed {
		t.Fatal("expected a rewrite")
	}
	if _, again := migrateStateToken(out); again {
		t.Fatal("second run must be a no-op (idempotent)")
	}
	var doc struct {
		Nodes []struct {
			ID   string `json:"id"`
			Data struct {
				Values map[string]string `json:"values"`
			} `json:"data"`
		} `json:"nodes"`
	}
	if err := json.Unmarshal(out, &doc); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	values := map[string]map[string]string{}
	for _, n := range doc.Nodes {
		values[n.ID] = n.Data.Values
	}
	var rules []struct {
		Name  string `json:"name"`
		Conds []struct {
			Field string `json:"field"`
			Value string `json:"value"`
		} `json:"conds"`
	}
	if err := json.Unmarshal([]byte(values["c#Cond"]["rules"]), &rules); err != nil {
		t.Fatalf("rules: %v", err)
	}
	if rules[0].Conds[0].Value != "system_error;sick" {
		t.Fatalf("State list = %q, want system_error;sick", rules[0].Conds[0].Value)
	}
	if rules[1].Conds[0].Value != "error" {
		t.Fatalf("item.result = %q, must stay error (query result, not a state)", rules[1].Conds[0].Value)
	}
	if got := values["k#List"]["value"]; got != "working;stopped;system_error;sick" {
		t.Fatalf("constant list = %q", got)
	}
	if got := values["k#Write"]["value"]; !strings.Contains(got, `"State":"system_error"`) {
		t.Fatalf("write value = %q", got)
	}
	if got := values["s#Legacy"]["newValues"]; got != "system_error;now" {
		t.Fatalf("legacy field write = %q, want system_error;now", got)
	}
}
