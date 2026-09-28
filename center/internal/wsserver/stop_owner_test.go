package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// TestStopOwnerGate registers two workspace eyes of the same OpenCode
// process, makes b1 the session paired eye via an active frame, and asserts a
// boss_stop from the serving eye fires OnBossStop while one from a non-serving
// eye is dropped by the selection gate.
func TestStopOwnerGate(t *testing.T) {
	s := New(Config{})
	regA := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1"}
	regB := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "b2"}
	wsA := mustRegisterEye(t, s, regA)
	wsB := mustRegisterEye(t, s, regB)
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}

	stopCh := make(chan string, 4)
	s.cfg.OnBossStop = func(p protocol.BossStopToolPayload) { stopCh <- p.SessionID }

	writeEvent(t, wsA, protocol.EventAgentTextOutput, "S1", protocol.ActiveTextDetail{})
	waitPairedEye(t, s, "S1", "b1")

	writeEvent(t, wsB, protocol.EventBossStop, "S1", protocol.BossStopDetail{RequestID: "r1"})
	select {
	case id := <-stopCh:
		t.Fatalf("non-serving eye OnBossStop session = %q", id)
	case <-time.After(150 * time.Millisecond):
	}

	// Serving eye b1 reports boss_stop: OnBossStop must fire.
	writeEvent(t, wsA, protocol.EventBossStop, "S1", protocol.BossStopDetail{RequestID: "r2"})
	select {
	case id := <-stopCh:
		if id != "S1" {
			t.Fatalf("serving eye OnBossStop session = %q, want S1", id)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("serving eye boss_stop did not trigger OnBossStop")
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
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}

	writeEvent(t, wsA, protocol.EventAgentTextOutput, "S1", protocol.ActiveTextDetail{})
	waitPairedEye(t, s, "S1", "b1")

	// b2 reports activity for the same session — paired eye must stay b1.
	writeEvent(t, wsB, protocol.EventAgentTextOutput, "S1", protocol.ActiveTextDetail{})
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
