// 新建默认状态（1s 扫表链）端到端：Go 创建行不再写任何生命周期字段——状态为空
// 的行是「画布还没盖章」的行（Go 只建行 + 出生时钟）。画布的 1s 扫表链在
// 判断状态为空 → 回填默认状态 分支里补上画布默认值（State=working +
// StateColor=#4cc157），条件只认「状态为空」，所以已有状态的行（含画布改名后
// 的名字）一个字段都不动。
package topologystore

import (
	"encoding/json"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// TestBuiltinFlowBackfillsDefaultState pins the canvas side of the creation
// contract: a stateless row (nothing but the activity clock) becomes a normal
// working row within one sweep — state and colour all written by the canvas —
// while a row that already carries a state is never touched, exactly as the
// sweep's own condition says (only `State empty` matches).
func TestBuiltinFlowBackfillsDefaultState(t *testing.T) {
	sh := newGraceSheet(t)
	// Stateless row: EnsureNodeForHost writes no lifecycle field, so this is
	// the state a Go-created row is really in.
	sh.EnsureNodeForHost("opencode", "h1", "stateless", nil)
	stateless, ok := sh.Find("stateless")
	if !ok || stateless.State != "" || stateless.StateColor != "" {
		t.Fatalf("fixture row should start stateless: %+v", stateless)
	}
	// Rows that already carry a state: a canvas stop and a canvas-renamed
	// state. Neither may be rewritten by the default branch.
	seed := func(id, fields, values string) {
		sh.EnsureNodeForHost("opencode", "h1", id, nil)
		base.EditSheet(base.SheetOption{
			Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
			WriteField: fields, NewValue: values, Mode: "writeThenRead",
		})
	}
	seed("stopped", "State", "stopped")
	seed("renamed", "State", "rolling_now")
	// SetHierarchy records the upward link without materializing a parent
	// that has not reported yet — there is no placeholder shell.
	sh.EnsureNodeForHost("opencode", "h1", "child", nil)
	sh.SetHierarchy("child", "ghost", 0)

	runSweepOnce(t, BuiltinDefaultFlow())

	n, ok := sh.Find("stateless")
	if !ok {
		t.Fatal("stateless row disappeared")
	}
	if n.State != "working" {
		t.Fatalf("State = %q, want %q (the sweep must write the canvas default)", n.State, "working")
	}
	if n.StateColor != "#4cc157" {
		t.Fatalf("StateColor = %q, want %q (canvas writes the colour with the state)", n.StateColor, "#4cc157")
	}
	if n.LastValidAt <= 0 {
		t.Fatalf("the backfill must not touch the activity clock: %+v", n)
	}
	// SetHierarchy no longer materializes an unreported parent, so no shell
	// exists for the sweep to stamp: the child keeps its recorded link and
	// stays a root.
	if got, ok := sh.Find("ghost"); ok {
		t.Fatalf("unknown parent must not be materialized: %+v", got)
	}
	if child, ok := sh.Find("child"); !ok || child.ParentSessionID != "ghost" || child.Parent != nil {
		t.Fatalf("child should keep the recorded link as a root: %+v", child)
	}

	// A second sweep must not churn the row (the rule is guarded on `State
	// empty`, so an already-stated row — including this freshly backfilled
	// one — is untouched).
	before := *n
	runSweepOnce(t, BuiltinDefaultFlow())
	after, _ := sh.Find("stateless")
	if after.State != before.State || after.StateColor != before.StateColor {
		t.Fatalf("second sweep rewrote the backfilled row: %+v -> %+v", before, after)
	}

	// The guarded rows stayed exactly as written: an already-stated stopped
	// row keeps its state, a canvas-renamed state keeps its name.
	if got, _ := sh.Find("stopped"); got.State != "stopped" {
		t.Fatalf("stopped row was rewritten: state=%q", got.State)
	}
	if got, _ := sh.Find("renamed"); got.State != "rolling_now" {
		t.Fatalf("renamed state was rewritten: state=%q", got.State)
	}
}

// TestBuiltinFlowDefaultStateBranchWiring pins the branch itself on the stored
// canvas: a `State empty` condition feeding a write whose value comes from the
// 默认状态写入值 constant, all inside the 1s sweep container. Deleting or
// unwiring any of the three nodes would be caught here.
func TestBuiltinFlowDefaultStateBranchWiring(t *testing.T) {
	var doc struct {
		Nodes []struct {
			ID   string `json:"id"`
			Data struct {
				CustomTitle string                     `json:"customTitle"`
				Parent      string                     `json:"parent"`
				Values      map[string]json.RawMessage `json:"values"`
			} `json:"data"`
		} `json:"nodes"`
		Edges []struct {
			Source       string `json:"source"`
			SourceHandle string `json:"sourceHandle"`
			Target       string `json:"target"`
			TargetHandle string `json:"targetHandle"`
		} `json:"edges"`
	}
	if err := json.Unmarshal(BuiltinDefaultFlow(), &doc); err != nil {
		t.Fatalf("flow unmarshal: %v", err)
	}
	ids := map[string]string{}
	parents := map[string]string{}
	cstValue := ""
	for _, n := range doc.Nodes {
		if n.Data.CustomTitle == "" {
			continue
		}
		ids[n.Data.CustomTitle] = n.ID
		parents[n.Data.CustomTitle] = n.Data.Parent
		if n.Data.CustomTitle == "默认状态写入值" {
			_ = json.Unmarshal(n.Data.Values["value"], &cstValue)
		}
	}
	if ids["判断状态为空"] == "" || ids["回填默认状态"] == "" || ids["默认状态写入值"] == "" {
		t.Fatalf("出厂画布缺少默认状态分支的节点: %+v", ids)
	}
	// The branch now lives in its own 「默认状态回填」card inside the sweep
	// container, so the requirement is "inside the 1s sweep container" — walk
	// the parent chain instead of pinning the direct parent.
	ancestors := map[string][]string{}
	for _, n := range doc.Nodes {
		var chain []string
		for pid := n.Data.Parent; pid != ""; {
			chain = append(chain, pid)
			var next string
			for _, p := range doc.Nodes {
				if p.ID == pid {
					next = p.Data.Parent
					break
				}
			}
			if next == pid {
				break
			}
			pid = next
		}
		ancestors[n.ID] = chain
	}
	for _, title := range []string{"判断状态为空", "回填默认状态", "默认状态写入值"} {
		found := false
		for _, anc := range ancestors[ids[title]] {
			if anc == "foreach-1" {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("%s 必须在 1s 扫表容器里（parent=%q）", title, parents[title])
		}
	}
	linked := func(src, srcHandle, tgt, tgtHandle string) bool {
		for _, e := range doc.Edges {
			if e.Source == src && e.SourceHandle == srcHandle && e.Target == tgt && e.TargetHandle == tgtHandle {
				return true
			}
		}
		return false
	}
	if !linked(ids["判断状态为空"], "out:stateUnset", ids["回填默认状态"], "in:data") {
		t.Fatal("「判断状态为空」的命中口没有接到「回填默认状态」的数据入口")
	}
	if !linked(ids["默认状态写入值"], "out", ids["回填默认状态"], "in:writeValues") {
		t.Fatal("「默认状态写入值」没有接到「回填默认状态」的写入值入口")
	}
	if got := cstValue; got != `{"State":"working","StateColor":"#4cc157"}` {
		t.Fatalf("默认状态写入值 = %q", got)
	}
}
