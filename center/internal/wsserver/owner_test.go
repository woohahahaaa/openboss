package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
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

// TestSendToPairedEyeFallbackHookAttributedAgent asserts a session attributed
// to a hook-attributed agent (chatgpt, see eyeconnect.TypeHookAttributed) is
// routed to a connected eye of that agent even though the session was never
// paired: hook-only hosts can never pair, so the pairing gate must not block
// their sessions.
func TestSendToPairedEyeFallbackHookAttributedAgent(t *testing.T) {
	s := New(Config{})
	reg := protocol.RegisterPayload{
		Agent: "chatgpt", EyeInstanceID: "c1", HostID: protocol.HostID("h1"),
		EyePID: -1, EyeStartedAtMs: -1, Directory: "/codex",
	}
	ws := mustRegisterEye(t, s, reg)
	s.SetSessionAgent("S1", "chatgpt")

	if err := s.SendToPairedEye("S1", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", Type: "test", Content: "hi"}); err != nil {
		t.Fatalf("SendToPairedEye for hook-attributed agent: %v", err)
	}
	if got := readFrame(t, ws, "chatgpt eye"); got.Type != protocol.FrameSendMessage {
		t.Fatalf("chatgpt eye frame type = %q, want send message", got.Type)
	}
}

// TestSendToPairedEyeKeepsStrictGateForPairableAgents asserts an unpaired
// session of a process-pairable agent (opencode) still fails with
// ErrNoPairedEye even when hooks attributed the agent: the cross-talk guard
// must not leak sends to an arbitrary eye of a multi-eye agent.
func TestSendToPairedEyeKeepsStrictGateForPairableAgents(t *testing.T) {
	s := New(Config{})
	reg := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1", EyeStartedAtMs: 1_700_000_000_000}
	wsA := mustRegisterEye(t, s, reg)
	s.SetSessionAgent("S1", "opencode")

	if err := s.SendToPairedEye("S1", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", Type: "reminder", Content: "hi"}); err != ErrNoPairedEye {
		t.Fatalf("SendToPairedEye error = %v, want ErrNoPairedEye", err)
	}
	expectSilence(t, wsA, "opencode eye")
}

// TestSendToPairedEyeMigratesAfterPairedEyeDisconnects asserts a reminder is
// re-routed to a live eye of the same process once the recorded paired eye
// disconnects, and the pairing follows the send so every later interaction
// keeps using the new eye.
func TestSendToPairedEyeMigratesAfterPairedEyeDisconnects(t *testing.T) {
	s := New(Config{})
	wsA := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1"})
	wsB := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "b2"})
	if !s.SelectProcess("opencode", 100) {
		t.Fatal("selection failed")
	}

	if err := wsA.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameEventActive,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.ActivePayload{SessionID: "S1"}),
	}); err != nil {
		t.Fatalf("write active: %v", err)
	}
	paired := waitForPairedEye(t, s, "S1")

	// Kill the paired eye's transport; the read loop drops it from the active
	// set, which is exactly the "host went away" condition of the reminder bug.
	_ = wsA.Close()
	waitUntil(t, 2*time.Second, func() bool { return !s.isConnected(paired) }, "paired eye still connected after close")

	if err := s.SendToPairedEye("S1", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", Type: "reminder", Content: "hi"}); err != nil {
		t.Fatalf("SendToPairedEye after disconnect: %v", err)
	}
	if got := readFrame(t, wsB, "fallback eye b2"); got.Type != protocol.FrameSendMessage {
		t.Fatalf("fallback eye frame type = %q, want remind", got.Type)
	}
	expectSilence(t, wsA, "dead eye b1")
	if got := s.getPairedEye("S1"); got == nil || got.register == nil || got.register.EyeInstanceID != "b2" {
		t.Fatalf("paired eye after migration = %v, want b2", got)
	}

	// The migrated pairing is authoritative for the next interaction too.
	if err := s.SendToPairedEye("S1", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", Type: "reminder", Content: "again"}); err != nil {
		t.Fatalf("second SendToPairedEye: %v", err)
	}
	if got := readFrame(t, wsB, "migrated eye b2"); got.Type != protocol.FrameSendMessage {
		t.Fatalf("migrated eye frame type = %q, want remind", got.Type)
	}
}

// TestSendToPairedEyeMigratesAfterSelectionMoves asserts the reminder follows
// the selected process: when the user switches processes, an interaction for
// a session paired to the old process is re-routed to the newly selected eye
// instead of dying with ErrNoPairedEye.
func TestSendToPairedEyeMigratesAfterSelectionMoves(t *testing.T) {
	s := New(Config{})
	wsA := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", GroupingMode: protocol.GroupingModeByProcess, EyeProcessId: 100, Directory: "/a", EyeInstanceID: "b1"})
	wsC := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", GroupingMode: protocol.GroupingModeByProcess, EyeProcessId: 200, Directory: "/c", EyeInstanceID: "b3"})
	if !s.SelectProcess("opencode", 100) {
		t.Fatal("selection 100 failed")
	}
	if err := wsA.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameEventActive,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.ActivePayload{SessionID: "S1"}),
	}); err != nil {
		t.Fatalf("write active: %v", err)
	}
	waitForPairedEye(t, s, "S1")

	if !s.SelectProcess("opencode", 200) {
		t.Fatal("selection 200 failed")
	}

	if err := s.SendToPairedEye("S1", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", Type: "reminder", Content: "hi"}); err != nil {
		t.Fatalf("SendToPairedEye after selection move: %v", err)
	}
	if got := readFrame(t, wsC, "newly selected eye b3"); got.Type != protocol.FrameSendMessage {
		t.Fatalf("newly selected eye frame type = %q, want remind", got.Type)
	}
	if got := s.getPairedEye("S1"); got == nil || got.register == nil || got.register.EyeInstanceID != "b3" {
		t.Fatalf("paired eye after migration = %v, want b3", got)
	}
}

// waitForPairedEye polls until the session got a recorded paired eye.
func waitForPairedEye(t *testing.T, s *Server, sessionID string) *conn {
	t.Helper()
	var paired *conn
	waitUntil(t, 2*time.Second, func() bool { paired = s.getPairedEye(sessionID); return paired != nil }, "no paired eye recorded")
	return paired
}

func waitUntil(t *testing.T, timeout time.Duration, cond func() bool, msg string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("timeout: " + msg)
}
