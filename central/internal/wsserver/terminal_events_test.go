package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/protocol"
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
	ws := mustRegisterBridge(t, s, protocol.RegisterPayload{
		Agent:            "opencode",
		BridgeProcessId:  100,
		BridgeInstanceID: "terminal-events",
		Directory:        "/terminal-events",
	})
	if !s.SelectProcess("opencode", 100) {
		t.Fatal("selection failed")
	}

	writeTerminalEvent(t, ws, protocol.FrameEventAbort, protocol.AbortEventPayload{SessionID: "abort"})
	writeTerminalEvent(t, ws, protocol.FrameEventIdle, protocol.IdleEventPayload{SessionID: "idle"})
	writeTerminalEvent(t, ws, protocol.FrameEventDeleted, protocol.DeletedEventPayload{SessionID: "deleted"})

	assertSessionID(t, abortIDs, "abort")
	assertSessionID(t, idleIDs, "idle")
	assertSessionID(t, deletedIDs, "deleted")
}

func writeTerminalEvent(t *testing.T, ws interface{ WriteJSON(any) error }, frameType string, payload any) {
	t.Helper()
	if err := ws.WriteJSON(protocol.Envelope{Type: frameType, TS: protocol.Now(), Payload: mustMarshal(payload)}); err != nil {
		t.Fatalf("write %s: %v", frameType, err)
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
