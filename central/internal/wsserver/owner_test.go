package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

// TestSendToPairedEyeDeliversOnlyToPairedEye registers two workspace eyes of the
// same parent process, marks one as the session paired eye via an event frame, and
// asserts a reminder reaches only the paired eye — the fix for duplicate injection
// in multi-workspace processes.
func TestSendToPairedEyeDeliversOnlyToPairedEye(t *testing.T) {
	s := New(Config{})
	regA := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1"}
	regB := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "b2"}
	wsA := mustRegisterEye(t, s, regA)
	wsB := mustRegisterEye(t, s, regB)
	if !s.SelectProcess("opencode", 100) {
		t.Fatal("selection failed")
	}
	if !s.SelectProcess("opencode", 100) {
		t.Fatal("selection failed")
	}

	// b1 reports activity for S1 → becomes paired eye. The server-side readLoop is
	// async, so give it a moment to record the paired eye before sending.
	if err := wsA.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameEventActive,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.ActivePayload{SessionID: "S1"}),
	}); err != nil {
		t.Fatalf("write active: %v", err)
	}
	time.Sleep(150 * time.Millisecond)

	if err := s.SendToPairedEye("S1", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", Type: "reminder", Content: "hi"}); err != nil {
		t.Fatalf("SendToPairedEye: %v", err)
	}

	if got := readFrame(t, wsA, "paired eye b1"); got.Type != protocol.FrameSendMessage {
		t.Fatalf("paired eye frame type = %q, want remind", got.Type)
	}
	expectSilence(t, wsB, "non-paired eye b2")
}

// TestSendToPairedEyeFallsBackToOneEye asserts that when no paired eye is recorded
// the reminder reaches exactly one eye of the selected process (not all of
// them), so a multi-workspace process still injects it once.
func TestSendToPairedEyeFallsBackToOneEye(t *testing.T) {
	s := New(Config{})
	regA := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1"}
	regB := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "b2"}
	wsA := mustRegisterEye(t, s, regA)
	wsB := mustRegisterEye(t, s, regB)
	if !s.SelectProcess("opencode", 100) {
		t.Fatal("selection failed")
	}

	if err := s.SendToPairedEye("S1", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", Type: "reminder", Content: "hi"}); err != ErrNoPairedEye {
		t.Fatalf("SendToPairedEye error = %v, want ErrNoPairedEye", err)
	}
	expectSilence(t, wsA, "eye a")
	expectSilence(t, wsB, "eye b")
}

// TestSendToPairedEyeFallsBackByDirectory asserts the no-paired eye fallback picks the
// eye whose workspace directory matches the session's recorded directory,
// not an arbitrary one.
func TestSendToPairedEyeFallsBackByDirectory(t *testing.T) {
	s := New(Config{})
	regA := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1"}
	regB := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "b2"}
	wsA := mustRegisterEye(t, s, regA)
	wsB := mustRegisterEye(t, s, regB)
	if !s.SelectProcess("opencode", 100) {
		t.Fatal("selection failed")
	}

	// Session belongs to workspace /b, even though b1 registered first.
	s.setDir("S1", "/b")

	if err := s.SendToPairedEye("S1", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", Type: "reminder", Content: "hi"}); err != ErrNoPairedEye {
		t.Fatalf("SendToPairedEye error = %v, want ErrNoPairedEye", err)
	}
	expectSilence(t, wsA, "workspace-a")
	expectSilence(t, wsB, "workspace-b")
}
