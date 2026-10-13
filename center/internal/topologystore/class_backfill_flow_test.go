// 类别回填（1s 扫表链）端到端：Go 侧不再按状态名推导 StateClass（名称映射已
// 删除），空类别行由画布用自身的状态清单补类别——终态状态清单 / 停止状态 /
// remind_failed，加上「在跑状态清单」「等待状态清单」两份小常量。sick 与未知名
// 状态保持无类别（既不活跃也不终结），已有类别的行一个字段都不动。
package topologystore

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// TestBuiltinFlowClassBackfill pins the canvas side of the class fallback:
// a row with an empty StateClass gets the class its state maps to, using the
// canvas's own editable lists; sick / unknown states stay classless; a row
// whose class is already set is never rewritten.
func TestBuiltinFlowClassBackfill(t *testing.T) {
	sh := newGraceSheet(t)
	ts := []struct {
		id    string
		state string
		class string
		want  string
	}{
		{id: "working", state: "working", want: sheet.StateClassActive},
		// A sub-session parent keeps its subsession_working state only while it
		// has a live child; the child (class active) also pins the parent's
		// frozen recomputation. This keeps the waiting-class assertion
		// observable instead of being demoted to working in the same sweep.
		{id: "waiting", state: "subsession_working", want: sheet.StateClassWaiting},
		{id: "stopped", state: "stopped", want: sheet.StateClassTerminal},
		{id: "remindFailed", state: "remind_failed", want: sheet.StateClassTerminal},
		{id: "error", state: "system_error", want: sheet.StateClassTerminal},
		{id: "deleted", state: "deleted", want: sheet.StateClassTerminal},
		{id: "archived", state: "archived", want: sheet.StateClassTerminal},
		{id: "parentArchived", state: "parent_archived", want: sheet.StateClassTerminal},
		{id: "sick", state: "sick", want: ""},
		{id: "unknown", state: "removed", want: ""},
		// Already classed: the canvas-written class wins over any name mapping.
		{id: "alreadyClassed", state: "working", class: sheet.StateClassTerminal, want: sheet.StateClassTerminal},
	}
	sh.EnsureNodeForHost("opencode", "h1", "waitingChild", []string{"waiting"})
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "waitingChild",
		WriteField: "StateClass", NewValue: sheet.StateClassActive, Mode: "writeThenRead",
	})
	for _, tc := range ts {
		sh.EnsureNodeForHost("opencode", "h1", tc.id, nil)
		base.EditSheet(base.SheetOption{
			Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: tc.id,
			WriteField: "State", NewValue: tc.state, Mode: "writeThenRead",
		})
		if tc.class != "" {
			base.EditSheet(base.SheetOption{
				Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: tc.id,
				WriteField: "StateClass", NewValue: tc.class, Mode: "writeThenRead",
			})
		}
	}

	runSweepOnce(t, BuiltinDefaultFlow())

	for _, tc := range ts {
		n, ok := sh.Find(tc.id)
		if !ok {
			t.Fatalf("%s row disappeared", tc.id)
		}
		if n.StateClass != tc.want {
			t.Fatalf("%s: StateClass = %q, want %q (state %q)", tc.id, n.StateClass, tc.want, n.State)
		}
		if got := n.StateClassValue(); got != tc.want {
			t.Fatalf("%s: StateClassValue() = %q, want %q", tc.id, got, tc.want)
		}
	}
}
