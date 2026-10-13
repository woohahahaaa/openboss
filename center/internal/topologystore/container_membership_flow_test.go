// 容器/编组的结构不变量：节点上的 data.parent 只是「显示归属」，引擎求容器
// 成员用的是父节点的 data.children（containerRoots 从 children 出发递归展开，
// 见 nodelogic/base/engine.go）。两者不一致时，节点既不在容器里执行、界面上
// 也从容器里消失（层级丢失）。出厂画布曾经漏挂 7 个节点（入口2 容器的查询
// 出错分支 6 个 + 重查循环 1 个），所以这里把它钉成不变量。
package topologystore

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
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
// 保证 foreach-1 直属成员数量不再回涨、foreach-2 保持「按分支收成 6 张卡 +
// 5 个散节点」的编排（见 TestBuiltinFlowForeachTwoBranchCards）。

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

// TestBuiltinFlowForeachTwoBranchCards: 逐条查证 EYE（foreach-2）按分支收成
// 6 张卡（查询成功 5 / 查询出错 9 / 查不到 7 / 已归档 5 / 父级归档 4 /
// 保持 working 3），容器层只留 5 个散节点（进入重查循环 / 重查循环 /
// 重查结束 / 重查结束写入值 / 重读会话记录）。分支卡片 + 重查循环 = 7 张卡。
func TestBuiltinFlowForeachTwoBranchCards(t *testing.T) {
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
	branches := map[string][]string{
		"group-f2-success": {
			"center/internal/nodelogic/condition.go#Condition#5",
			"center/internal/nodelogic/datatable.go#SessionSheet#5",
			"center/internal/nodelogic/datatable.go#SessionSheet#6",
			"center/internal/nodelogic/datatable.go#SessionSheet#4",
			"center/internal/nodelogic/constant.go#Constant#6",
		},
		"group-f2-error": {
			"center/internal/nodelogic/condition.go#Condition#4",
			"center/internal/nodelogic/condition.go#Condition#23",
			"center/internal/nodelogic/datatable.go#SessionSheet#38",
			"center/internal/nodelogic/datatable.go#SessionSheet#39",
			"center/internal/nodelogic/condition.go#Condition#24",
			"center/internal/nodelogic/datatable.go#SessionSheet#7",
			"center/internal/nodelogic/constant.go#Constant#25",
			"center/internal/nodelogic/constant.go#Constant#26",
			"center/internal/nodelogic/constant.go#Constant#8",
		},
		"group-f2-notfound": {
			"center/internal/nodelogic/datatable.go#SessionSheet#9",
			"center/internal/nodelogic/condition.go#Condition#7",
			"center/internal/nodelogic/datatable.go#SessionSheet#10",
			"center/internal/nodelogic/datatable.go#SessionSheet#11",
			"center/internal/nodelogic/condition.go#Condition#21",
			"center/internal/nodelogic/constant.go#Constant#9",
			"center/internal/nodelogic/constant.go#Constant#10",
		},
		"group-f2-archived": {
			"center/internal/nodelogic/condition.go#Condition#22",
			"center/internal/nodelogic/datatable.go#SessionSheet#13",
			"center/internal/nodelogic/constant.go#Constant#12",
			"center/internal/nodelogic/datatable.go#SessionSheet#31",
			"center/internal/nodelogic/constant.go#Constant#13",
		},
		"group-f2-parent-archived": {
			"center/internal/nodelogic/datatable.go#SessionSheet#35",
			"center/internal/nodelogic/condition.go#Condition#20",
			"center/internal/nodelogic/datatable.go#SessionSheet#36",
			"center/internal/nodelogic/constant.go#Constant#24",
		},
		"group-f2-keep-working": {
			"center/internal/nodelogic/condition.go#Condition#6",
			"center/internal/nodelogic/datatable.go#SessionSheet#8",
			"center/internal/nodelogic/constant.go#Constant#7",
		},
	}
	loose := []string{
		"center/internal/nodelogic/datatable.go#SessionSheet#21",
		"loop-1",
		"center/internal/nodelogic/datatable.go#SessionSheet#12",
		"center/internal/nodelogic/constant.go#Constant#11",
		"center/internal/nodelogic/datatable.go#SessionSheet#37",
	}
	want := len(branches) + len(loose)
	if got := len(children["foreach-2"]); got != want {
		t.Fatalf("foreach-2 直属成员 = %d，want %d（6 张分支卡 + 重查循环 + 5 散节点）", got, want)
	}
	for gid, members := range branches {
		if byID[gid] != "group" {
			t.Errorf("%s 必须是组卡片（type=%q）", gid, byID[gid])
		}
		if parents[gid] != "foreach-2" || !containsID(children["foreach-2"], gid) {
			t.Errorf("%s 必须在 foreach-2 里（parent=%q）", gid, parents[gid])
		}
		if got := children[gid]; len(got) != len(members) {
			t.Errorf("%s 成员数 = %d，want %d：%v", gid, len(got), len(members), got)
		}
		for _, m := range members {
			if parents[m] != gid {
				t.Errorf("%s 的 parent = %q，want %q（分支节点必须装进分支卡）", m, parents[m], gid)
			}
			if !containsID(children[gid], m) {
				t.Errorf("%s 未列进 %s.children", m, gid)
			}
		}
	}
	for _, id := range loose {
		if parents[id] != "foreach-2" || !containsID(children["foreach-2"], id) {
			t.Errorf("%s 应保持散在 foreach-2（parent=%q）", id, parents[id])
		}
	}
	if id := "center/internal/nodelogic/datatable.go#SessionSheet#40"; parents[id] != "loop-1" || !containsID(children["loop-1"], id) {
		t.Errorf("%s 必须留在重查循环里（parent=%q）", id, parents[id])
	}
	// 重查循环的聚合输出改写成「成员 → 外部」的直达边（触发器容器输出口的
	// 语义也走同一套），跨卡连接一律经卡片的 gin:/gout: 端口。
	apiCount := 0
	for _, n := range doc.Nodes {
		if strings.HasPrefix(n.ID, "port-in-group-f2-") || strings.HasPrefix(n.ID, "port-out-group-f2-") {
			apiCount++
		}
	}
	if apiCount == 0 {
		t.Error("分支卡的跨卡连接应经端口节点（port-*-group-f2-*）")
	}
}

// TestBuiltinFlowTriggerScopes 钉住出厂画布的触发器容器：三个入口编组迁移成
// Trigger: Eye Event / Trigger: Timer(30) / Trigger: Timer(1) 容器；角色信息
// （role/triggerKind/periodParam）随扫描定义挂在容器 data.node 上，引擎按角色
// 识别、不认名字；老的可放置触发节点已从画布消失。
func TestBuiltinFlowTriggerScopes(t *testing.T) {
	var doc struct {
		Nodes []struct {
			ID   string `json:"id"`
			Type string `json:"type"`
			Data struct {
				Title    string                     `json:"title"`
				Custom   string                     `json:"customTitle"`
				Children []string                   `json:"children"`
				Parent   string                     `json:"parent"`
				Values   map[string]json.RawMessage `json:"values"`
				Node     struct {
					ID          string `json:"id"`
					Name        string `json:"name"`
					Role        string `json:"role"`
					TriggerKind string `json:"triggerKind"`
					PeriodParam string `json:"periodParam"`
				} `json:"node"`
			} `json:"data"`
		} `json:"nodes"`
	}
	if err := json.Unmarshal(BuiltinDefaultFlow(), &doc); err != nil {
		t.Fatalf("builtin flow does not parse: %v", err)
	}
	byID := map[string]int{}
	for i, n := range doc.Nodes {
		byID[n.ID] = i
		if n.Type == "function" {
			switch n.Data.Node.ID {
			case "center/internal/nodelogic/triggers.go#Timer", "center/internal/nodelogic/triggers.go#EyeEvent":
				t.Fatalf("画布仍保留老的可放置触发节点 %s", n.ID)
			}
		}
	}
	scopes := []struct {
		id, kind, period string
		children         int
	}{
		{"trigger-eye-1", "event", "", 8},
		{"trigger-timer-30", "timer", "30", 5},
		{"trigger-timer-1", "timer", "1", 2},
	}
	for _, want := range scopes {
		i, ok := byID[want.id]
		if !ok {
			t.Fatalf("出厂画布缺少触发器容器 %s", want.id)
		}
		n := doc.Nodes[i]
		if n.Type != "foreach" {
			t.Errorf("%s type = %q，want foreach（容器）", want.id, n.Type)
		}
		if n.Data.Node.Role != "trigger" {
			t.Errorf("%s 的 data.node.role = %q，want trigger", want.id, n.Data.Node.Role)
		}
		if n.Data.Node.TriggerKind != want.kind {
			t.Errorf("%s 的 triggerKind = %q，want %q", want.id, n.Data.Node.TriggerKind, want.kind)
		}
		if want.kind == "timer" && n.Data.Node.PeriodParam != "periodSeconds" {
			t.Errorf("%s 的 periodParam = %q，want periodSeconds", want.id, n.Data.Node.PeriodParam)
		}
		if n.Data.Parent != "" {
			t.Errorf("%s 不能在别的容器里（parent=%q）", want.id, n.Data.Parent)
		}
		if len(n.Data.Children) != want.children {
			t.Errorf("%s 成员数 = %d，want %d", want.id, len(n.Data.Children), want.children)
		}
		if want.period != "" {
			var got string
			if raw := n.Data.Values["periodSeconds"]; raw != nil {
				_ = json.Unmarshal(raw, &got)
			}
			if got != want.period {
				t.Errorf("%s periodSeconds = %q，want %q", want.id, got, want.period)
			}
		}
	}
	// 事件触发器内的 Eye Event Info 是普通函数节点（无角色字段）。
	info, ok := byID["center/internal/nodelogic/triggerscope.go#EyeEventInfo"]
	if !ok {
		t.Fatal("出厂画布缺少 Eye Event Info 节点")
	}
	if doc.Nodes[info].Data.Parent != "trigger-eye-1" {
		t.Errorf("Eye Event Info 的 parent = %q，want trigger-eye-1", doc.Nodes[info].Data.Parent)
	}
	flow := BuiltinDefaultFlow()
	if err := ValidateFlow(flow); err != nil {
		t.Fatalf("ValidateFlow: %v", err)
	}
	if issues, err := LinkIssues(flow); err != nil || len(issues) != 0 {
		t.Fatalf("出厂画布链接应全绿: %v / %v", issues, err)
	}
}

// TestBuiltinFlowChildCheckParameterWiring pins the child-check cards on the
// factory canvas: the merged Subsession Check card (group-default-6) now holds
// a ChildCheck instance — ...#ChildCheck#2 — whose states/field are plain
// canvas values, and all three ChildCheck instances speak the same state-name
// vocabulary: 检查子会话 and 检查活跃类别子 judge by State against
// working;subsession_working, while 检查冷冻子 keeps its Frozen probe.
func TestBuiltinFlowChildCheckParameterWiring(t *testing.T) {
	var doc struct {
		Nodes []struct {
			ID   string `json:"id"`
			Type string `json:"type"`
			Data struct {
				Children []string                   `json:"children"`
				Values   map[string]json.RawMessage `json:"values"`
				Node     struct {
					ID   string `json:"id"`
					Name string `json:"name"`
				} `json:"node"`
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

	// 合并后的卡片：group-default-6 里的实例是 ChildCheck#2；旧的
	// SubsessionCheck 实例已从画布消失（节点类型列表里也没有它了）。
	const mergedID = "center/internal/nodelogic/childcheck.go#ChildCheck#2"
	if _, ok := byID["center/internal/nodelogic/subsessioncheck.go#SubsessionCheck"]; ok {
		t.Fatal("画布仍保留旧的 Subsession Check 实例（类型已并入 Child Check）")
	}
	mi, ok := byID[mergedID]
	if !ok {
		t.Fatalf("画布缺少合并后的实例 %s", mergedID)
	}
	merged := doc.Nodes[mi]
	if merged.Type != "function" || merged.Data.Node.Name != "Child Check" {
		t.Fatalf("%s = type %q / node %q，want function / Child Check", mergedID, merged.Type, merged.Data.Node.Name)
	}
	if p := doc.Nodes[byID["group-default-6"]]; !containsID(p.Data.Children, mergedID) {
		t.Fatalf("group-default-6 未把 %s 列进 children", mergedID)
	}

	// ChildCheck instances: state names on the canvas, no class vocabulary.
	checkValues := func(id string, wantStates, wantField string) {
		t.Helper()
		n := doc.Nodes[byID[id]]
		var states string
		if err := json.Unmarshal(n.Data.Values["states"], &states); err != nil || states != wantStates {
			t.Fatalf("%s states = %q (err %v), want %q", id, states, err, wantStates)
		}
		var field string
		if err := json.Unmarshal(n.Data.Values["field"], &field); err != nil || field != wantField {
			t.Fatalf("%s field = %q (err %v), want %q", id, field, err, wantField)
		}
	}
	checkValues(mergedID, "working;subsession_working", "State")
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

// TestBuiltinFlowChildCheckStatesDrivePromotion 子会话活跃状态清单是卡片上的
// 画布值（合并前由容器面板的暴露参数提供），并真的驱动扫表链的子会话判定：
// 出厂清单下 working 子会话把父提升为 subsession_working；把卡片清单改成
// custom_running 后，只有该状态的子会话才计数（改名不改代码）。
func TestBuiltinFlowChildCheckStatesDrivePromotion(t *testing.T) {
	sh := newGraceSheet(t)
	mk := func(id, parent, state string) {
		var ancestors []string
		if parent != "" {
			ancestors = []string{parent}
		}
		sh.EnsureNodeForHost("opencode", "h1", id, ancestors)
		base.EditSheet(base.SheetOption{
			Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
			WriteField: "State", NewValue: state, Mode: "writeThenRead",
		})
	}
	mk("P", "", "working")
	mk("C", "P", "working")
	mk("Q", "", "working")
	mk("QC", "Q", "custom_running")

	// 出厂卡片清单：working 计数 → P 提升；custom_running 不计数 → Q 不动。
	runSweepOnce(t, BuiltinDefaultFlow())
	if n, _ := sh.Find("P"); n.State != "subsession_working" {
		t.Fatalf("P 有 working 子会话应提升 subsession_working，got %q", n.State)
	}
	if n, _ := sh.Find("Q"); n.State != "working" {
		t.Fatalf("Q 的子状态不在卡片清单里，不该提升，got %q", n.State)
	}

	// 卡片改值：清单只留 custom_running——Q 提升，P 退回（working 不再命中）。
	const mergedChildCheck = "center/internal/nodelogic/childcheck.go#ChildCheck#2"
	runSweepOnce(t, withNodeValue(t, BuiltinDefaultFlow(), mergedChildCheck, "states", "custom_running"))
	if n, _ := sh.Find("Q"); n.State != "subsession_working" {
		t.Fatalf("卡片清单含 custom_running 后 Q 应提升，got %q", n.State)
	}
	if n, _ := sh.Find("P"); n.State != "working" {
		t.Fatalf("卡片清单不再含 working 后 P 应退回 working，got %q", n.State)
	}
}

// withNodeValue 复制出厂画布，把某个函数节点的配置参数改成新值（模拟用户在
// 卡片配置区改值后画布落盘）。
func withNodeValue(t *testing.T, flow []byte, nodeID, param, value string) []byte {
	t.Helper()
	var doc map[string]any
	if err := json.Unmarshal(flow, &doc); err != nil {
		t.Fatalf("flow unmarshal: %v", err)
	}
	nodes, _ := doc["nodes"].([]any)
	patched := false
	for _, raw := range nodes {
		n, _ := raw.(map[string]any)
		if n["id"] != nodeID {
			continue
		}
		data, _ := n["data"].(map[string]any)
		values, _ := data["values"].(map[string]any)
		if values == nil {
			values = map[string]any{}
			data["values"] = values
		}
		values[param] = value
		patched = true
	}
	if !patched {
		t.Fatalf("画布上找不到节点 %s", nodeID)
	}
	out, err := json.Marshal(doc)
	if err != nil {
		t.Fatalf("flow marshal: %v", err)
	}
	return out
}
