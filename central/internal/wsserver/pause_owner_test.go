package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

// TestAnyBridgePauseTriggersOnPause registers two workspace bridges of the
// same OpenCode process, makes b1 the session owner via an active frame, and
// asserts a pause from either bridge — owner or not — fires OnPause. A pause
// is a global fact about the session, so it must never be dropped just because
// it arrived from a non-owner bridge.
func TestAnyBridgePauseTriggersOnPause(t *testing.T) {
	s := New(Config{})
	regA := protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/a", BridgeInstanceID: "b1"}
	regB := protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/b", BridgeInstanceID: "b2"}
	wsA := mustRegisterBridge(t, s, regA)
	wsB := mustRegisterBridge(t, s, regB)
	if !s.SelectProcess("opencode", 100) {
		t.Fatal("selection failed")
	}

	pauseCh := make(chan string, 4)
	s.cfg.OnPause = func(p protocol.PausePayload) { pauseCh <- p.SessionID }

	if err := wsA.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameEventActive,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.ActivePayload{SessionID: "S1"}),
	}); err != nil {
		t.Fatalf("write active: %v", err)
	}
	waitOwner(t, s, "S1", "b1")

	// Non-owner b2 reports pause: must still fire OnPause.
	if err := wsB.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameEventPause,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.PausePayload{SessionID: "S1"}),
	}); err != nil {
		t.Fatalf("write pause (non-owner): %v", err)
	}
	select {
	case id := <-pauseCh:
		if id != "S1" {
			t.Fatalf("non-owner OnPause session = %q, want S1", id)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("non-owner pause did not trigger OnPause")
	}

	// Owner b1 reports pause: OnPause must fire.
	if err := wsA.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameEventPause,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.PausePayload{SessionID: "S1"}),
	}); err != nil {
		t.Fatalf("write pause (owner): %v", err)
	}
	select {
	case id := <-pauseCh:
		if id != "S1" {
			t.Fatalf("owner OnPause session = %q, want S1", id)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("owner pause did not trigger OnPause")
	}
}

// TestActiveDoesNotStealOwner asserts the session owner stays fixed on the
// first reporting bridge even when another workspace bridge of the same
// process reports activity afterwards.
func TestActiveDoesNotStealOwner(t *testing.T) {
	s := New(Config{})
	regA := protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/a", BridgeInstanceID: "b1"}
	regB := protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/b", BridgeInstanceID: "b2"}
	wsA := mustRegisterBridge(t, s, regA)
	wsB := mustRegisterBridge(t, s, regB)
	if !s.SelectProcess("opencode", 100) {
		t.Fatal("selection failed")
	}

	if err := wsA.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameEventActive,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.ActivePayload{SessionID: "S1"}),
	}); err != nil {
		t.Fatalf("write active b1: %v", err)
	}
	waitOwner(t, s, "S1", "b1")

	// b2 reports activity for the same session — owner must stay b1.
	if err := wsB.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameEventActive,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.ActivePayload{SessionID: "S1"}),
	}); err != nil {
		t.Fatalf("write active b2: %v", err)
	}
	time.Sleep(150 * time.Millisecond)

	if err := s.SendToOwner("S1", protocol.FrameRemind, protocol.RemindPayload{SessionID: "S1", Text: "hi"}); err != nil {
		t.Fatalf("SendToOwner: %v", err)
	}
	if got := readFrame(t, wsA, "owner b1"); got.Type != protocol.FrameRemind {
		t.Fatalf("b1 frame type = %q, want remind", got.Type)
	}
	expectSilence(t, wsB, "non-owner b2")
}

// waitOwner polls until a session has an owner bridge, failing on timeout.
func waitOwner(t *testing.T, s *Server, sessionID, who string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if s.getOwner(sessionID) != nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("no owner recorded for %s by %s", sessionID, who)
}
