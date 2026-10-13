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
