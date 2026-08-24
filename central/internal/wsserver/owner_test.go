package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

// TestSendToOwnerDeliversOnlyToOwner registers two workspace bridges of the
// same parent process, marks one as the session owner via an event frame, and
// asserts a reminder reaches only the owner — the fix for duplicate injection
// in multi-workspace processes.
func TestSendToOwnerDeliversOnlyToOwner(t *testing.T) {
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

	// b1 reports activity for S1 → becomes owner. The server-side readLoop is
	// async, so give it a moment to record the owner before sending.
	if err := wsA.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameEventActive,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.ActivePayload{SessionID: "S1"}),
	}); err != nil {
		t.Fatalf("write active: %v", err)
	}
	time.Sleep(150 * time.Millisecond)

	if err := s.SendToOwner("S1", protocol.FrameRemind, protocol.RemindPayload{SessionID: "S1", Text: "hi"}); err != nil {
		t.Fatalf("SendToOwner: %v", err)
	}

	if got := readFrame(t, wsA, "owner b1"); got.Type != protocol.FrameRemind {
		t.Fatalf("owner frame type = %q, want remind", got.Type)
	}
	expectSilence(t, wsB, "non-owner b2")
}

// TestSendToOwnerFallsBackToOneBridge asserts that when no owner is recorded
// the reminder reaches exactly one bridge of the selected process (not all of
// them), so a multi-workspace process still injects it once.
func TestSendToOwnerFallsBackToOneBridge(t *testing.T) {
	s := New(Config{})
	regA := protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/a", BridgeInstanceID: "b1"}
	regB := protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/b", BridgeInstanceID: "b2"}
	wsA := mustRegisterBridge(t, s, regA)
	wsB := mustRegisterBridge(t, s, regB)
	if !s.SelectProcess("opencode", 100) {
		t.Fatal("selection failed")
	}

	if err := s.SendToOwner("S1", protocol.FrameRemind, protocol.RemindPayload{SessionID: "S1", Text: "hi"}); err != nil {
		t.Fatalf("SendToOwner: %v", err)
	}
	// One of the two receives it; the other must stay silent.
	first := readFrame(t, wsA, "a")
	second := wsB
	if first.Type == protocol.FrameRemind {
		// b1 got it → b2 must be silent.
		second = wsB
	} else {
		// fallback picked b2 instead; b1 (which returned a non-remind frame)
		// is the silent path — not expected, fail.
		t.Fatalf("unexpected first frame type %q", first.Type)
	}
	expectSilence(t, second, "non-target")
}

// TestSendToOwnerFallsBackByDirectory asserts the no-owner fallback picks the
// bridge whose workspace directory matches the session's recorded directory,
// not an arbitrary one.
func TestSendToOwnerFallsBackByDirectory(t *testing.T) {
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

	if err := s.SendToOwner("S1", protocol.FrameRemind, protocol.RemindPayload{SessionID: "S1", Text: "hi"}); err != nil {
		t.Fatalf("SendToOwner: %v", err)
	}
	if got := readFrame(t, wsB, "workspace-b"); got.Type != protocol.FrameRemind {
		t.Fatalf("b2 (owner workspace) frame type = %q, want remind", got.Type)
	}
	expectSilence(t, wsA, "non-owner workspace-a")
}
