package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

// TestSendToServingBridgeDeliversOnlyToServingBridge registers two workspace bridges of the
// same parent process, marks one as the session serving bridge via an event frame, and
// asserts a reminder reaches only the serving bridge — the fix for duplicate injection
// in multi-workspace processes.
func TestSendToServingBridgeDeliversOnlyToServingBridge(t *testing.T) {
	s := New(Config{})
	regA := protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/a", BridgeInstanceID: "b1"}
	regB := protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/b", BridgeInstanceID: "b2"}
	wsA := mustRegisterBridge(t, s, regA)
	wsB := mustRegisterBridge(t, s, regB)
	if !s.SelectProcess("opencode", 100) {
		t.Fatal("selection failed")
	}
	if !s.SelectProcess("opencode", 100) {
		t.Fatal("selection failed")
	}

	// b1 reports activity for S1 → becomes serving bridge. The server-side readLoop is
	// async, so give it a moment to record the serving bridge before sending.
	if err := wsA.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameEventActive,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.ActivePayload{SessionID: "S1"}),
	}); err != nil {
		t.Fatalf("write active: %v", err)
	}
	time.Sleep(150 * time.Millisecond)

	if err := s.SendToServingBridge("S1", protocol.FrameRemind, protocol.RemindPayload{SessionID: "S1", Text: "hi"}); err != nil {
		t.Fatalf("SendToServingBridge: %v", err)
	}

	if got := readFrame(t, wsA, "serving bridge b1"); got.Type != protocol.FrameRemind {
		t.Fatalf("serving bridge frame type = %q, want remind", got.Type)
	}
	expectSilence(t, wsB, "non-serving bridge b2")
}

// TestSendToServingBridgeFallsBackToOneBridge asserts that when no serving bridge is recorded
// the reminder reaches exactly one bridge of the selected process (not all of
// them), so a multi-workspace process still injects it once.
func TestSendToServingBridgeFallsBackToOneBridge(t *testing.T) {
	s := New(Config{})
	regA := protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/a", BridgeInstanceID: "b1"}
	regB := protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/b", BridgeInstanceID: "b2"}
	wsA := mustRegisterBridge(t, s, regA)
	wsB := mustRegisterBridge(t, s, regB)
	if !s.SelectProcess("opencode", 100) {
		t.Fatal("selection failed")
	}

	if err := s.SendToServingBridge("S1", protocol.FrameRemind, protocol.RemindPayload{SessionID: "S1", Text: "hi"}); err != ErrNoBridge {
		t.Fatalf("SendToServingBridge error = %v, want ErrNoBridge", err)
	}
	expectSilence(t, wsA, "bridge a")
	expectSilence(t, wsB, "bridge b")
}

// TestSendToServingBridgeFallsBackByDirectory asserts the no-serving bridge fallback picks the
// bridge whose workspace directory matches the session's recorded directory,
// not an arbitrary one.
func TestSendToServingBridgeFallsBackByDirectory(t *testing.T) {
	s := New(Config{})
	regA := protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/a", BridgeInstanceID: "b1"}
	regB := protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/b", BridgeInstanceID: "b2"}
	wsA := mustRegisterBridge(t, s, regA)
	wsB := mustRegisterBridge(t, s, regB)
	if !s.SelectProcess("opencode", 100) {
		t.Fatal("selection failed")
	}

	// Session belongs to workspace /b, even though b1 registered first.
	s.setDir("S1", "/b")

	if err := s.SendToServingBridge("S1", protocol.FrameRemind, protocol.RemindPayload{SessionID: "S1", Text: "hi"}); err != ErrNoBridge {
		t.Fatalf("SendToServingBridge error = %v, want ErrNoBridge", err)
	}
	expectSilence(t, wsA, "workspace-a")
	expectSilence(t, wsB, "workspace-b")
}
