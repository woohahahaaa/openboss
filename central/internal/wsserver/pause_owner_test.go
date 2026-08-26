package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

// TestAnyBridgePauseTriggersOnPause registers two workspace bridges of the
// same OpenCode process, makes b1 the session serving bridge via an active frame, and
// asserts a pause from either bridge — serving bridge or not — fires OnPause. A pause
// is a global fact about the session, so it must never be dropped just because
// it arrived from a non-serving bridge.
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
	waitServingBridge(t, s, "S1", "b1")

	if err := wsB.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameEventPause,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.PausePayload{SessionID: "S1"}),
	}); err != nil {
		t.Fatalf("write pause (non-serving bridge): %v", err)
	}
	select {
	case id := <-pauseCh:
		t.Fatalf("non-serving bridge OnPause session = %q", id)
	case <-time.After(150 * time.Millisecond):
	}

	// Serving bridge b1 reports pause: OnPause must fire.
	if err := wsA.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameEventPause,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.PausePayload{SessionID: "S1"}),
	}); err != nil {
		t.Fatalf("write pause (serving bridge): %v", err)
	}
	select {
	case id := <-pauseCh:
		if id != "S1" {
			t.Fatalf("serving bridge OnPause session = %q, want S1", id)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("serving bridge pause did not trigger OnPause")
	}
}

// TestActiveDoesNotStealServingBridge asserts the session serving bridge stays fixed on the
// first reporting bridge even when another workspace bridge of the same
// process reports activity afterwards.
func TestActiveDoesNotStealServingBridge(t *testing.T) {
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
	waitServingBridge(t, s, "S1", "b1")

	// b2 reports activity for the same session — serving bridge must stay b1.
	if err := wsB.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameEventActive,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.ActivePayload{SessionID: "S1"}),
	}); err != nil {
		t.Fatalf("write active b2: %v", err)
	}
	time.Sleep(150 * time.Millisecond)

	if err := s.SendToServingBridge("S1", protocol.FrameRemind, protocol.RemindPayload{SessionID: "S1", Text: "hi"}); err != nil {
		t.Fatalf("SendToServingBridge: %v", err)
	}
	if got := readFrame(t, wsA, "serving bridge b1"); got.Type != protocol.FrameRemind {
		t.Fatalf("b1 frame type = %q, want remind", got.Type)
	}
	expectSilence(t, wsB, "non-serving bridge b2")
}

// waitServingBridge polls until a session has a serving bridge, failing on timeout.
func waitServingBridge(t *testing.T, s *Server, sessionID, who string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if s.getServingBridge(sessionID) != nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("no serving bridge recorded for %s by %s", sessionID, who)
}
