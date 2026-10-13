package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// TestStopFromLatestEyeBindsSession registers two workspace eyes of the same
// OpenCode process and asserts a boss_stop is processed no matter which eye
// reports it — under the latest-reporter rule the reporting eye also becomes
// the session's bound eye.
func TestStopFromLatestEyeBindsSession(t *testing.T) {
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

	// b2 reports boss_stop: the frame is processed and b2 takes the session over.
	writeEvent(t, wsB, protocol.EventBossStop, "S1", protocol.BossStopDetail{RequestID: "r1"})
	select {
	case id := <-stopCh:
		if id != "S1" {
			t.Fatalf("b2 OnBossStop session = %q, want S1", id)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("b2 boss_stop did not trigger OnBossStop")
	}
	if got := s.getPairedEye("S1"); got == nil || got.name != "b2" {
		t.Fatalf("paired eye after b2 boss_stop = %v, want b2", got)
	}
}

// TestActiveFromLatestEyeTakesOver asserts that after another workspace eye of
// the same process reports the session, that eye is the one later sends are
// routed to.
func TestActiveFromLatestEyeTakesOver(t *testing.T) {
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

	// b2 reports activity for the same session — it becomes the bound eye.
	writeEvent(t, wsB, protocol.EventAgentTextOutput, "S1", protocol.ActiveTextDetail{})
	time.Sleep(150 * time.Millisecond)

	if err := s.SendToPairedEye("S1", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", Type: "reminder", Content: "hi"}); err != nil {
		t.Fatalf("SendToPairedEye: %v", err)
	}
	if got := readFrame(t, wsB, "latest reporter b2"); got.Type != protocol.FrameSendMessage {
		t.Fatalf("b2 frame type = %q, want remind", got.Type)
	}
	expectSilence(t, wsA, "superseded eye b1")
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
