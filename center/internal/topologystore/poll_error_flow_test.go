package topologystore

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// Poll-error debounce, driven through the shipped default canvas: one or two
// consecutive query errors no longer flip a working session (a transient blip
// must not kill a live session), and the third writes system_error — the
// terminal state the existing grace eviction reclaims (stopGraceMin, no
// activity), so a session whose owner eye never comes back is eventually
// removed instead of lingering forever.
//
// This is the canvas-side answer to "fallback answers must not delete a
// session": the reclaim is driven by the session's OWN unanswered polls, never
// by another eye's "not found".
func TestBuiltinFlowPollErrorDebounce(t *testing.T) {
	// Given — one working session whose owner never answers.
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	defer base.SetRuntime(nil)
	sh.EnsureNodeForHost("opencode", "h1", "E", nil)
	base.EditSheet(base.SheetOption{Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "E", WriteField: "State", NewValue: sheet.StateWorking, Mode: "writeThenRead"})
	base.SetRuntime(&base.Runtime{
		Sheet: sh,
		QuerySession: func(_, _, sid string) (string, string, map[string]string) {
			if sid == "E" {
				return "error", "owner eye did not answer", nil
			}
			return "ok", "", nil
		},
	})
	eng, err := base.NewEngine(BuiltinDefaultFlow(), nodelogic.NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine(builtin): %v", err)
	}
	cycle := func(n int) {
		t.Helper()
		for i := 0; i < n; i++ {
			if err := eng.RunPollResult(map[string]any{}); err != nil {
				t.Fatalf("RunPollResult: %v", err)
			}
		}
	}
	state := func() string {
		t.Helper()
		n, ok := sh.Find("E")
		if !ok {
			return ""
		}
		return n.State
	}

	// When — the first two consecutive errors arrive.
	cycle(2)

	// Then — the session is untouched and the streak counts the errors.
	if s := state(); s != sheet.StateWorking {
		t.Fatalf("after 2 error cycles → %q, want working (debounce)", s)
	}
	if n, _ := sh.Find("E"); n.PollErrorStreak != 2 || n.PollErrorStreakAt == 0 {
		t.Fatalf("streak = %d (at %d), want 2 with a start timestamp", n.PollErrorStreak, n.PollErrorStreakAt)
	}

	// When — the third error crosses the threshold.
	cycle(1)

	// Then — system_error.
	if s := state(); s != sheet.StateError {
		t.Fatalf("after 3 error cycles → %q, want system_error", s)
	}

	// Then — the session lands in the terminal system_error state. The terminal
	// grace (stopGraceMin, no activity) then evicts it — that eviction is the
	// poller's WalkAndEnqueue path, covered by
	// TestWalkAndEnqueueEvictsStaleErrorAndDeleted; the canvas itself only
	// decides the state, which is what this test pins.
	if s := state(); s != sheet.StateError {
		t.Fatalf("after 3 error cycles → %q, want system_error", s)
	}
	if n, _ := sh.Find("E"); n.PollErrorStreak != 3 {
		t.Fatalf("streak after threshold = %d, want 3", n.PollErrorStreak)
	}
}
