// 容器/编组的结构不变量：节点上的 data.parent 只是「显示归属」，引擎求容器
// 成员用的是父节点的 data.children（containerRoots 从 children 出发递归展开，
// 见 nodelogic/base/engine.go）。两者不一致时，节点既不在容器里执行、界面上
// 也从容器里消失（层级丢失）。出厂画布曾经漏挂 7 个节点（入口2 容器的查询
// 出错分支 6 个 + 重查循环 1 个），所以这里把它钉成不变量。
package topologystore

import (
	"encoding/json"
	"testing"
)

type membershipDoc struct {
	Nodes []struct {
		ID   string `json:"id"`
		Type string `json:"type"`
		Data struct {
			Parent   string   `json:"parent"`
			Children []string `json:"children"`
		} `json:"data"`
	} `json:"nodes"`
}

// TestBuiltinFlowContainerMembershipConsistent asserts the invariant on the
// factory canvas: every node that declares a parent is listed in that parent's
// children, every child reference resolves, and every parent is a real
// container/group.
func TestBuiltinFlowContainerMembershipConsistent(t *testing.T) {
	var doc membershipDoc
	if err := json.Unmarshal(BuiltinDefaultFlow(), &doc); err != nil {
		t.Fatalf("builtin flow does not parse: %v", err)
	}
	byID := map[string]int{}
	for i, n := range doc.Nodes {
		byID[n.ID] = i
	}
	for _, n := range doc.Nodes {
		if n.Data.Parent == "" {
			continue
		}
		pi, ok := byID[n.Data.Parent]
		if !ok {
			t.Errorf("%s: parent %q does not exist", n.ID, n.Data.Parent)
			continue
		}
		p := doc.Nodes[pi]
		if p.Type != "group" && p.Type != "foreach" {
			t.Errorf("%s: parent %q is type %q, want group/foreach", n.ID, n.Data.Parent, p.Type)
		}
		if !containsID(p.Data.Children, n.ID) {
			t.Errorf("%s: parent %q children do not list it (engine would not run it inside the container)", n.ID, n.Data.Parent)
		}
	}
	for _, n := range doc.Nodes {
		for _, c := range n.Data.Children {
			if _, ok := byID[c]; !ok {
				t.Errorf("%s: children reference unknown node %q", n.ID, c)
			}
		}
	}
}

// TestBuiltinFlowQueryErrorBranchInsideContainer pins the specific regression:
// the query-error branch (判断首次查询出错 → 记查询出错/累计查询出错 → 重读
// 查询出错计数 → 判断查询出错次数) must belong to its containers, otherwise the
// poll-error handling silently stops running on a factory-default canvas.
func TestBuiltinFlowQueryErrorBranchInsideContainer(t *testing.T) {
	var doc membershipDoc
	if err := json.Unmarshal(BuiltinDefaultFlow(), &doc); err != nil {
		t.Fatalf("builtin flow does not parse: %v", err)
	}
	children := map[string][]string{}
	parents := map[string]string{}
	for _, n := range doc.Nodes {
		children[n.ID] = n.Data.Children
		parents[n.ID] = n.Data.Parent
	}
	for _, id := range []string{
		"center/internal/nodelogic/condition.go#Condition#23",
		"center/internal/nodelogic/datatable.go#SessionSheet#38",
		"center/internal/nodelogic/datatable.go#SessionSheet#39",
		"center/internal/nodelogic/constant.go#Constant#25",
		"center/internal/nodelogic/constant.go#Constant#26",
		"center/internal/nodelogic/condition.go#Condition#24",
	} {
		parent := parents[id]
		if parent == "" || !containsID(children[parent], id) {
			t.Errorf("%s must be a member of its container (parent %q)", id, parent)
		}
	}
	if id := "center/internal/nodelogic/datatable.go#SessionSheet#40"; !containsID(children[parents[id]], id) {
		t.Errorf("%s must be a member of its loop (parent %q)", id, parents[id])
	}
}

func containsID(list []string, id string) bool {
	for _, x := range list {
		if x == id {
			return true
		}
	}
	return false
}

// --- 出厂画布的编排风格守卫 -------------------------------------------------
//
// 用户在画布上手工编排的规矩：一条内聚的链路必须装进自己的组卡片里，容器
// 只留少量散节点（宽限链那种「一条边一个节点」的碎片），不要把一长串节点平
// 铺在容器里。这个测试把两块新链路（冷冻·解冻 / 默认状态回填）钉在组里，同时
// 保证 foreach-1 直属成员数量不再回涨、foreach-2 保持「1 张卡片 + 散节点」的
// 风格。

const (
	sweepFreezeGroup = "group-default-11"
	sweepStateGroup  = "group-default-13"
)

var sweepNewGroups = map[string][]string{
	sweepFreezeGroup: {
		"center/internal/nodelogic/condition.go#Condition#26",
		"center/internal/nodelogic/datatable.go#SessionSheet#42",
		"center/internal/nodelogic/constant.go#Constant#30",
		"center/internal/nodelogic/childcheck.go#ChildCheck",
		"center/internal/nodelogic/condition.go#Condition#30",
		"center/internal/nodelogic/childcheck.go#ChildCheck#1",
		"center/internal/nodelogic/condition.go#Condition#31",
		"center/internal/nodelogic/condition.go#Condition#32",
		"center/internal/nodelogic/condition.go#Condition#33",
		"center/internal/nodelogic/datatable.go#SessionSheet#48",
		"center/internal/nodelogic/datatable.go#SessionSheet#49",
		"center/internal/nodelogic/constant.go#Constant#37",
		"center/internal/nodelogic/constant.go#Constant#38",
		"center/internal/nodelogic/constant.go#Constant#39",
	},
	sweepStateGroup: {
		"center/internal/nodelogic/condition.go#Condition#35",
		"center/internal/nodelogic/constant.go#Constant#40",
		"center/internal/nodelogic/datatable.go#SessionSheet#50",
	},
}

// TestBuiltinFlowSweepContainerOrganisation: 逐条巡检会话（foreach-1）的直属
// 成员必须保持「卡片 + 少量散节点」的编排——两条新链路各自装进组卡片，容器
// 直属成员 ≤ 13；一长串节点平铺回容器（界面上一眼乱）会在这里被拦下。
func TestBuiltinFlowSweepContainerOrganisation(t *testing.T) {
	var doc membershipDoc
	if err := json.Unmarshal(BuiltinDefaultFlow(), &doc); err != nil {
		t.Fatalf("builtin flow does not parse: %v", err)
	}
	children := map[string][]string{}
	parents := map[string]string{}
	byID := map[string]string{} // id -> type
	for _, n := range doc.Nodes {
		children[n.ID] = n.Data.Children
		parents[n.ID] = n.Data.Parent
		byID[n.ID] = n.Type
	}
	if len(children["foreach-1"]) > 13 {
		t.Fatalf("foreach-1 直属成员 = %d，超过 13：链路又被平铺进容器了", len(children["foreach-1"]))
	}
	for gid, members := range sweepNewGroups {
		if byID[gid] != "group" {
			t.Errorf("%s 必须是组卡片（type=%q）", gid, byID[gid])
		}
		if parents[gid] != "foreach-1" {
			t.Errorf("%s 必须在 foreach-1 里（parent=%q）", gid, parents[gid])
		}
		if !containsID(children["foreach-1"], gid) {
			t.Errorf("%s 未列进 foreach-1.children", gid)
		}
		got := children[gid]
		if len(got) != len(members) {
			t.Errorf("%s 成员数 = %d，want %d", gid, len(got), len(members))
		}
		for _, m := range members {
			if parents[m] != gid {
				t.Errorf("%s 的 parent = %q，want %q（链路节点必须装进组卡片）", m, parents[m], gid)
			}
			if !containsID(got, m) {
				t.Errorf("%s 未列进 %s.children", m, gid)
			}
		}
	}
	// 容器里只留宽限链那 6 个散节点（外加 7 张卡片）：判断终态宽限 +
	// 删除过期会话 + 重读会话记录（宽限）+ 终态状态清单 + 停止状态 + 终态宽限秒数。
	loose := []string{
		"center/internal/nodelogic/condition.go#Condition#8",
		"center/internal/nodelogic/datatable.go#SessionSheet#15",
		"center/internal/nodelogic/datatable.go#SessionSheet#41",
		"center/internal/nodelogic/constant.go#Constant#27",
		"center/internal/nodelogic/constant.go#Constant#28",
		"center/internal/nodelogic/constant.go#Constant#29",
	}
	for _, id := range loose {
		if parents[id] != "foreach-1" || !containsID(children["foreach-1"], id) {
			t.Errorf("%s 应当保持散在 foreach-1（parent=%q）", id, parents[id])
		}
	}
	if got := len(children["foreach-1"]); got != 13 {
		t.Errorf("foreach-1 直属成员 = %d，want 13（7 卡片 + 6 散节点）", got)
	}
}

// TestBuiltinFlowForeachTwoKeepsLooseStyle: 逐条查证 EYE（foreach-2）保持
// 「1 张卡片（重查循环）+ 散节点」的编排：新链路不建组，但也不能变成
// 全平铺的裸链——它们仍是容器的直属成员（引擎按容器根投递）。
func TestBuiltinFlowForeachTwoKeepsLooseStyle(t *testing.T) {
	var doc membershipDoc
	if err := json.Unmarshal(BuiltinDefaultFlow(), &doc); err != nil {
		t.Fatalf("builtin flow does not parse: %v", err)
	}
	children := map[string][]string{}
	parents := map[string]string{}
	byID := map[string]string{}
	for _, n := range doc.Nodes {
		children[n.ID] = n.Data.Children
		parents[n.ID] = n.Data.Parent
		byID[n.ID] = n.Type
	}
	cards := 0
	for _, c := range children["foreach-2"] {
		if byID[c] == "group" || byID[c] == "foreach" {
			cards++
		}
	}
	if cards != 1 {
		t.Fatalf("foreach-2 卡片数 = %d，want 1（重查循环）", cards)
	}
	for _, id := range []string{
		"center/internal/nodelogic/condition.go#Condition#23",
		"center/internal/nodelogic/condition.go#Condition#24",
		"center/internal/nodelogic/datatable.go#SessionSheet#38",
		"center/internal/nodelogic/datatable.go#SessionSheet#39",
		"center/internal/nodelogic/constant.go#Constant#25",
		"center/internal/nodelogic/constant.go#Constant#26",
	} {
		if parents[id] != "foreach-2" || !containsID(children["foreach-2"], id) {
			t.Errorf("%s 应当散在 foreach-2（parent=%q）", id, parents[id])
		}
	}
	if id := "center/internal/nodelogic/datatable.go#SessionSheet#40"; parents[id] != "loop-1" || !containsID(children["loop-1"], id) {
		t.Errorf("%s 必须留在重查循环里（parent=%q）", id, parents[id])
	}
}

// TestBuiltinFlowSubsessionCheckParameterWiring pins the canvas-parameterised
// Subsession Check node: its states/field values are canvas data — states
// links to the 「子会话活跃状态清单」 exposed parameter on the foreach-1
// container panel (editable from the container panel), field is the literal
// State. The two ChildCheck instances follow the same state-name vocabulary:
// 检查活跃类别子 judges by State against working;subsession_working, while
// 检查冷冻子 keeps its Frozen probe.
func TestBuiltinFlowSubsessionCheckParameterWiring(t *testing.T) {
	var doc struct {
		Nodes []struct {
			ID   string `json:"id"`
			Data struct {
				Values  map[string]json.RawMessage `json:"values"`
				Exposed []struct {
					ID    string `json:"id"`
					Label string `json:"label"`
					Type  string `json:"type"`
					Value string `json:"value"`
					Src   struct {
						Node  string `json:"node"`
						Param string `json:"param"`
					} `json:"src"`
				} `json:"exposed"`
			} `json:"data"`
		} `json:"nodes"`
	}
	if err := json.Unmarshal(BuiltinDefaultFlow(), &doc); err != nil {
		t.Fatalf("builtin flow does not parse: %v", err)
	}
	byID := map[string]int{}
	for i, n := range doc.Nodes {
		byID[n.ID] = i
	}

	const ssID = "center/internal/nodelogic/subsessioncheck.go#SubsessionCheck"
	ss := doc.Nodes[byID[ssID]]
	var link struct {
		Expose string `json:"$expose"`
	}
	if err := json.Unmarshal(ss.Data.Values["states"], &link); err != nil {
		t.Fatalf("Subsession Check states is not an expose link: %v", err)
	}
	if link.Expose != "e3" {
		t.Fatalf("Subsession Check states links %q, want e3", link.Expose)
	}
	var field string
	if err := json.Unmarshal(ss.Data.Values["field"], &field); err != nil || field != "State" {
		t.Fatalf("Subsession Check field = %q (err %v), want State", field, err)
	}

	// The container panel carries the exposed child-state list (editable there;
	// the node only links to it).
	f1 := doc.Nodes[byID["foreach-1"]]
	found := false
	for _, e := range f1.Data.Exposed {
		if e.ID != "e3" {
			continue
		}
		found = true
		if e.Label != "子会话活跃状态清单" || e.Type != "string" || e.Value != "working;subsession_working" {
			t.Fatalf("exposed e3 = %+v", e)
		}
		if e.Src.Node != ssID || e.Src.Param != "states" {
			t.Fatalf("exposed e3 src = %+v, want the Subsession Check states param", e.Src)
		}
	}
	if !found {
		t.Fatal("foreach-1 面板缺少「子会话活跃状态清单」暴露参数 e3")
	}

	// ChildCheck instances: state names on the canvas, no class vocabulary.
	checkValues := func(id string, wantStates, wantField string) {
		t.Helper()
		n := doc.Nodes[byID[id]]
		var states string
		if err := json.Unmarshal(n.Data.Values["states"], &states); err != nil || states != wantStates {
			t.Fatalf("%s states = %q (err %v), want %q", id, states, err, wantStates)
		}
		if err := json.Unmarshal(n.Data.Values["field"], &field); err != nil || field != wantField {
			t.Fatalf("%s field = %q (err %v), want %q", id, field, err, wantField)
		}
	}
	checkValues("center/internal/nodelogic/childcheck.go#ChildCheck", "working;subsession_working", "State")
	checkValues("center/internal/nodelogic/childcheck.go#ChildCheck#1", "true", "Frozen")

	// The factory canvas must still load: link check clean (no dangling /
	// type-mismatch / cycle), engine builds.
	flow := BuiltinDefaultFlow()
	if err := ValidateFlow(flow); err != nil {
		t.Fatalf("ValidateFlow: %v", err)
	}
	if issues, err := LinkIssues(flow); err != nil || len(issues) != 0 {
		t.Fatalf("出厂画布链接应全绿: %v / %v", issues, err)
	}
}
