// 冻结（Frozen）计算（1s 扫表链）端到端：Go 侧不再每轮重算 Frozen（该
// 重算方法已删除），画布按同一套语义写：父节点只要有
// 状态命中活跃清单（working/subsession_working）的直接子，或任何直接子的
// Frozen=true（递归传播），自己就是 Frozen=true；否则写 false。子状态
// sick/terminal、无子、以及没有任何活跃后代的父节点都回到不冻结。
package topologystore

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

func seedFrozenRow(t *testing.T, sh *sheet.Sheet, id string, parent string, state string) {
	t.Helper()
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

// TestBuiltinFlowFrozenComputation pins the canvas frozen recompute: a parent
// with a live child freezes; no live child unfreezes (even when the
// stored flag was stale-true); sick/terminal children never freeze; and a
// frozen child propagates up (grandparent freezes one sweep after the parent).
func TestBuiltinFlowFrozenComputation(t *testing.T) {
	sh := newGraceSheet(t)

	// P -> C (live child): P must freeze, C must not.
	seedFrozenRow(t, sh, "P", "", "working")
	seedFrozenRow(t, sh, "C", "P", "working")

	// Q: no children, stale-true flag must be cleared to false.
	sh.EnsureNodeForHost("opencode", "h1", "Q", nil)
	if n, _ := sh.Find("Q"); n != nil {
		n.Frozen = true
	}

	// S -> sickC (a sick child is not a live state and must not freeze S).
	seedFrozenRow(t, sh, "S", "", "working")
	seedFrozenRow(t, sh, "sickC", "S", "sick")

	// G -> M -> L: M is not directly live (its state is not in the list), so
	// only the recursive propagation of M's Frozen can freeze G.
	seedFrozenRow(t, sh, "G", "", "working")
	seedFrozenRow(t, sh, "M", "G", "custom_wait")
	seedFrozenRow(t, sh, "L", "M", "working")

	// Round 1: direct freeze/unfreeze lands; M freezes from its live child.
	runSweepOnce(t, BuiltinDefaultFlow())
	if n, _ := sh.Find("P"); !n.Frozen {
		t.Fatal("P with a live child must be frozen")
	}
	if n, _ := sh.Find("C"); n.Frozen {
		t.Fatal("C has no children and must not be frozen")
	}
	if n, _ := sh.Find("Q"); n.Frozen {
		t.Fatal("Q has no live child; the stale Frozen=true must be cleared")
	}
	if n, _ := sh.Find("S"); n.Frozen {
		t.Fatal("S has only a sick child and must not be frozen")
	}
	if n, _ := sh.Find("M"); !n.Frozen {
		t.Fatal("M with a live child must be frozen")
	}
	if n, _ := sh.Find("L"); n.Frozen {
		t.Fatal("L must not be frozen")
	}

	// Round 2: M's frozen flag propagates to G (recursion), and the second
	// round must not flip anything back.
	runSweepOnce(t, BuiltinDefaultFlow())
	if n, _ := sh.Find("G"); !n.Frozen {
		t.Fatal("G must freeze via its frozen child M (recursive propagation)")
	}
	for _, id := range []string{"P", "M", "G"} {
		if n, _ := sh.Find(id); !n.Frozen {
			t.Fatalf("%s must stay frozen on the next sweep", id)
		}
	}
	for _, id := range []string{"C", "Q", "S", "L"} {
		if n, _ := sh.Find(id); n.Frozen {
			t.Fatalf("%s must stay unfrozen on the next sweep", id)
		}
	}
}
