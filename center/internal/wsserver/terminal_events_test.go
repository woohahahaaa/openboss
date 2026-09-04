package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

func TestTerminalEventsReachConfiguredCallbacks(t *testing.T) {
	abortIDs := make(chan string, 1)
	idleIDs := make(chan string, 1)
	deletedIDs := make(chan string, 1)
	s := New(Config{
		OnAbort:   func(p protocol.AbortEventPayload) { abortIDs <- p.SessionID },
		OnIdle:    func(p protocol.IdleEventPayload) { idleIDs <- p.SessionID },
		OnDeleted: func(p protocol.DeletedEventPayload) { deletedIDs <- p.SessionID },
	})
	ws := mustRegisterEye(t, s, protocol.RegisterPayload{
		Agent:         "opencode",
		EyeProcessId:  100,
		EyeInstanceID: "terminal-events",
		Directory:     "/terminal-events",
	})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}

	writeEvent(t, ws, protocol.EventSessionAbort, "abort", protocol.AbortDetail{})
	writeEvent(t, ws, protocol.EventSessionIdle, "idle", protocol.IdleDetail{})
	writeEvent(t, ws, protocol.EventSessionDeleted, "deleted", protocol.DeletedDetail{})

	assertSessionID(t, abortIDs, "abort")
	assertSessionID(t, idleIDs, "idle")
	assertSessionID(t, deletedIDs, "deleted")
}

func writeEvent(t *testing.T, ws interface{ WriteJSON(any) error }, eventType, sessionID string, detail any) {
	t.Helper()
	env := eventEnvelope("opencode", "test-host", eventType, detail)
	env.SessionID = sessionID
	if err := ws.WriteJSON(env); err != nil {
		t.Fatalf("write %s: %v", eventType, err)
	}
}

func assertSessionID(t *testing.T, ids <-chan string, want string) {
	t.Helper()
	select {
	case got := <-ids:
		if got != want {
			t.Fatalf("sessionID = %q, want %q", got, want)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("did not receive %q", want)
	}
}
