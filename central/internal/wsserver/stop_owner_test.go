package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

// TestAnyEyeStopTriggersOnStop registers two workspace eyes of the
// same OpenCode process, makes b1 the session paired eye via an active frame, and
// asserts a stop from either eye — paired eye or not — fires OnStop. A stop
// is a global fact about the session, so it must never be dropped just because
// it arrived from a non-paired eye.
func TestAnyEyeStopTriggersOnStop(t *testing.T) {
	s := New(Config{})
	regA := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1"}
	regB := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "b2"}
	wsA := mustRegisterEye(t, s, regA)
	wsB := mustRegisterEye(t, s, regB)
	if !s.SelectProcess("opencode", 100) {
		t.Fatal("selection failed")
	}

	stopCh := make(chan string, 4)
	s.cfg.OnStop = func(p protocol.StopPayload) { stopCh <- p.SessionID }

	if err := wsA.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameEventActive,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.ActivePayload{SessionID: "S1"}),
	}); err != nil {
		t.Fatalf("write active: %v", err)
	}
	waitPairedEye(t, s, "S1", "b1")

	if err := wsB.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameEventStop,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.StopPayload{SessionID: "S1"}),
	}); err != nil {
		t.Fatalf("write stop (non-paired eye): %v", err)
	}
	select {
	case id := <-stopCh:
		t.Fatalf("non-paired eye OnStop session = %q", id)
	case <-time.After(150 * time.Millisecond):
	}

	// Serving eye b1 reports stop: OnStop must fire.
	if err := wsA.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameEventStop,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.StopPayload{SessionID: "S1"}),
	}); err != nil {
		t.Fatalf("write stop (paired eye): %v", err)
	}
	select {
	case id := <-stopCh:
		if id != "S1" {
			t.Fatalf("paired eye OnStop session = %q, want S1", id)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("paired eye stop did not trigger OnStop")
	}
}

// TestActiveDoesNotStealPairedEye asserts the session paired eye stays fixed on the
// first reporting eye even when another workspace eye of the same
// process reports activity afterwards.
func TestActiveDoesNotStealPairedEye(t *testing.T) {
	s := New(Config{})
	regA := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1"}
	regB := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "b2"}
	wsA := mustRegisterEye(t, s, regA)
	wsB := mustRegisterEye(t, s, regB)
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
	waitPairedEye(t, s, "S1", "b1")

	// b2 reports activity for the same session — paired eye must stay b1.
	if err := wsB.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameEventActive,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.ActivePayload{SessionID: "S1"}),
	}); err != nil {
		t.Fatalf("write active b2: %v", err)
	}
	time.Sleep(150 * time.Millisecond)

	if err := s.SendToPairedEye("S1", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", Type: "reminder", Content: "hi"}); err != nil {
		t.Fatalf("SendToPairedEye: %v", err)
	}
	if got := readFrame(t, wsA, "paired eye b1"); got.Type != protocol.FrameSendMessage {
		t.Fatalf("b1 frame type = %q, want remind", got.Type)
	}
	expectSilence(t, wsB, "non-paired eye b2")
}

// waitPairedEye polls until a session has a paired eye, failing on timeout.
func waitPairedEye(t *testing.T, s *Server, sessionID, who string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if s.getPairedEye(sessionID) != nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("no paired eye recorded for %s by %s", sessionID, who)
}
