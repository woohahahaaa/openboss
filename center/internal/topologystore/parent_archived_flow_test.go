// 出厂画布的父级归档分支（入口2 逐条查证 EYE）端到端：
// 自己不是 archived 时读父记录，父为 archived/parent_archived → 落
// parent_archived；自己的 archived 优先于 parent_archived；父正常/无父不受影响。
package topologystore

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

func TestBuiltinFlowParentArchived(t *testing.T) {
	sh := sheet.New(5, nil)
	for _, id := range []string{"P", "C", "R", "P2", "C2", "P3", "C3"} {
		sh.EnsureNodeForHost("opencode", "h1", id, nil)
	}
	// 父链：C→P（父归档）、C2→P2（父归档 + 自己归档）、C3→P3（父正常）。
	sh.EnsureNodeForHost("opencode", "h1", "C", []string{"P"})
	sh.EnsureNodeForHost("opencode", "h1", "C2", []string{"P2"})
	sh.EnsureNodeForHost("opencode", "h1", "C3", []string{"P3"})
	writeState := func(id, state string) {
		base.EditSheet(base.SheetOption{
			Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
			WriteField: "State", NewValue: state, Mode: "writeThenRead",
		})
	}
	for _, id := range []string{"C", "R", "C2", "C3", "P3"} {
		writeState(id, sheet.StateWorking)
	}
	writeState("P", sheet.StateArchived)
	writeState("P2", sheet.StateArchived)

	// 轮询剧本：C2 自己的结果 archived（优先），父 P/P2 由 EYE 上报 archived；
	// 其余 ok。
	res := map[string]string{"C2": "archived", "P": "archived", "P2": "archived"}
	base.SetRuntime(&base.Runtime{
		Sheet: sh,
		QuerySession: func(_host, _agent, sid string) (string, string, map[string]string) {
			if r, ok := res[sid]; ok {
				return r, "", nil
			}
			return "ok", "", nil
		},
	})
	defer base.SetRuntime(nil)

	eng, err := base.NewEngine(BuiltinDefaultFlow(), nodelogic.NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine(builtin): %v", err)
	}
	if err := eng.RunPollResult(map[string]any{}); err != nil {
		t.Fatalf("RunPollResult: %v", err)
	}

	state := func(id string) (string, string) {
		n, ok := sh.Find(id)
		if !ok {
			t.Fatalf("session %s missing from sheet", id)
		}
		return n.State, n.StateColor
	}
	if s, _ := state("C"); s != sheet.StateParentArchived {
		t.Fatalf("C (parent archived) → %q, want parent_archived", s)
	}
	if _, c := state("C"); c != "#868686" {
		t.Fatalf("C StateColor = %q, want #868686", c)
	}
	if s, _ := state("C2"); s != sheet.StateArchived {
		t.Fatalf("C2 (own archived) → %q, want archived (own beats parent)", s)
	}
	if s, _ := state("C3"); s != sheet.StateWorking {
		t.Fatalf("C3 (parent working) → %q, want working", s)
	}
	if s, _ := state("R"); s != sheet.StateWorking {
		t.Fatalf("R (root) → %q, want working", s)
	}
	if s, _ := state("P"); s != sheet.StateArchived {
		t.Fatalf("P mutated to %q, want archived", s)
	}
}
