package reminder

import (
	"context"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// TestProcessGateFollowsStateClassNotStateName pins the canvas-owned lifecycle
// contract on the reminder dispatch gate: the gate reads the session's
// StateClass (written by the canvas next to the state), so a state the user
// renamed — as long as its class says "active" — is still reminded, and a
// renamed terminal state is still exempt. An un-classed row is exempt too:
// Go no longer maps state names to classes (the canvas 1s sweep backfills an
// empty class from its own state lists).
func TestProcessGateFollowsStateClassNotStateName(t *testing.T) {
	tests := []struct {
		name       string
		state      string
		class      string
		clearClass bool
		wantRemind bool
	}{
		{name: "renamed active state is remindable", state: "running_now", class: sheet.StateClassActive, wantRemind: true},
		{name: "renamed terminal state is exempt", state: "removed", class: sheet.StateClassTerminal, wantRemind: false},
		{name: "un-classed row is exempt until the canvas classes it", state: "working", clearClass: true, wantRemind: false},
		{name: "un-classed deleted row stays exempt", state: "deleted", clearClass: true, wantRemind: false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			// Given — one sheet row whose class (or legacy name) decides.
			sh := sheet.New(1, nil)
			seedActive(sh, "a", nil, 1000)
			base.SetRuntime(&base.Runtime{Sheet: sh})
			t.Cleanup(func() { base.SetRuntime(nil) })
			base.EditSheet(base.SheetOption{
				Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "a",
				WriteField: "State", NewValue: tt.state, Mode: "writeThenRead",
			})
			if tt.class != "" {
				base.EditSheet(base.SheetOption{
					Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "a",
					WriteField: "StateClass", NewValue: tt.class, Mode: "writeThenRead",
				})
			}
			if tt.clearClass {
				// Explicit null clears the field (an empty string means "write
				// nothing" in the write contract).
				base.EditSheet(base.SheetOption{
					Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "a",
					WriteValues: map[string]string{"StateClass": base.NullValue}, Mode: "writeThenRead",
				})
			}
			n, ok := sh.Find("a")
			if !ok {
				t.Fatal("node missing")
			}
			q, sender := newTestQueue(sh, 3)

			// When — the queue dispatches the session.
			q.Enqueue(n)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			go q.Run(ctx)

			// Then — reminded or skipped according to the class.
			select {
			case got := <-sender.reminds:
				if !tt.wantRemind {
					t.Fatalf("session %q (class %q) got a reminder: %q", tt.state, tt.class, got)
				}
			case <-time.After(200 * time.Millisecond):
				if tt.wantRemind {
					t.Fatalf("session %q (class %q) was not reminded", tt.state, tt.class)
				}
			}
		})
	}
}
