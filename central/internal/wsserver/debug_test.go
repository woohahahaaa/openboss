package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/debuglog"
	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

// waitFor polls cond until it holds or the deadline expires.
func waitFor(t *testing.T, cond func() bool, what string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// TestDebugCapture_inboundFrameObservedBeforeSelectionGate pins the Debug.md
// §4/§7 property: with capture enabled, a frame from an unselected connection
// (whose business handling is ignored) is still observable in the debug log,
// and it is attributed to the right connection.
func TestDebugCapture_inboundFrameObservedBeforeSelectionGate(t *testing.T) {
	s := New(Config{DebugLog: debuglog.New()})
	regA := protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/a", BridgeInstanceID: "b1"}
	regB := protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 200, ParentProcessId: 9001, Directory: "/b", BridgeInstanceID: "b2"}
	wsA := mustRegisterBridge(t, s, regA)
	wsB := mustRegisterBridge(t, s, regB)
	if !s.SelectProcess("opencode", 100) {
		t.Fatal("selection failed")
	}
	s.cfg.DebugLog.Enable()

	// b2 is NOT the selected process: business logic ignores this frame, but
	// the capture at the top of dispatch must still observe it.
	if err := wsB.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameEventActive,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.ActivePayload{SessionID: "S2"}),
	}); err != nil {
		t.Fatal(err)
	}
	var ev debuglog.DebugEvent
	waitFor(t, func() bool {
		for _, e := range s.cfg.DebugLog.List(20) {
			if e.SessionID == "S2" {
				ev = e
				return true
			}
		}
		return false
	}, "inbound frame capture from unselected conn")
	if ev.Kind != debuglog.KindFrame || ev.Direction != debuglog.DirIn || ev.Event != protocol.FrameEventActive {
		t.Fatalf("ev = %+v", ev)
	}
	if ev.BridgeID != "b2" || ev.Agent != "opencode" {
		t.Fatalf("conn identity = %+v, want b2/opencode", ev)
	}
	_ = wsA
}

// TestDebugCapture_commandOutAndReceipt pins the minimal chain (Debug.md §6
// items 3-5): a routed reminder is recorded as an outbound command to the
// serving bridge, and the bridge's ack is recorded as a central success
// result.
func TestDebugCapture_commandOutAndReceipt(t *testing.T) {
	s := New(Config{DebugLog: debuglog.New()})
	wsA := mustRegisterBridge(t, s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/a", BridgeInstanceID: "b1"})
	if !s.SelectProcess("opencode", 100) {
		t.Fatal("selection failed")
	}
	s.cfg.DebugLog.Enable()

	if err := wsA.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameEventActive,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.ActivePayload{SessionID: "S1"}),
	}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return s.getServingBridge("S1") != nil }, "serving bridge established")

	if err := s.SendToServingBridge("S1", protocol.FrameRemind, protocol.RemindPayload{SessionID: "S1", Text: "hi"}); err != nil {
		t.Fatalf("SendToServingBridge: %v", err)
	}
	_ = readFrame(t, wsA, "remind frame") // drain so the ack below is the only traffic

	var cmd debuglog.DebugEvent
	waitFor(t, func() bool {
		for _, e := range s.cfg.DebugLog.List(20) {
			if e.Kind == debuglog.KindCommand && e.SessionID == "S1" {
				cmd = e
				return true
			}
		}
		return false
	}, "command-out capture")
	if cmd.Direction != debuglog.DirOut || cmd.Event != "send.reminder" || cmd.BridgeID != "b1" {
		t.Fatalf("cmd = %+v, want out/send.reminder/b1", cmd)
	}

	if err := wsA.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameRemindAck,
		TS:      protocol.Now(),
		ID:      "req-1",
		Payload: mustMarshal(protocol.RemindAckPayload{SessionID: "S1", RequestID: "req-1", BridgeInstanceID: "b1"}),
	}); err != nil {
		t.Fatal(err)
	}
	var res debuglog.DebugEvent
	waitFor(t, func() bool {
		for _, e := range s.cfg.DebugLog.List(20) {
			if e.Kind == debuglog.KindResult && e.SessionID == "S1" && e.Result == debuglog.ResultSuccess {
				res = e
				return true
			}
		}
		return false
	}, "receipt capture")
	if res.Direction != debuglog.DirCentral || res.Event != "send.reminder" {
		t.Fatalf("res = %+v, want central/send.reminder", res)
	}
}

// TestDebugCapture_routeNotFound pins that a command routed to a session with
// no serving bridge is recorded as a central not-found result.
func TestDebugCapture_routeNotFound(t *testing.T) {
	s := New(Config{DebugLog: debuglog.New()})
	s.cfg.DebugLog.Enable()
	if err := s.SendToServingBridge("S1", protocol.FrameAbort, protocol.AbortPayload{SessionID: "S1"}); err != ErrNoBridge {
		t.Fatalf("SendToServingBridge error = %v, want ErrNoBridge", err)
	}
	var res debuglog.DebugEvent
	waitFor(t, func() bool {
		for _, e := range s.cfg.DebugLog.List(20) {
			if e.Kind == debuglog.KindResult && e.SessionID == "S1" {
				res = e
				return true
			}
		}
		return false
	}, "route-not-found capture")
	if res.Result != debuglog.ResultNotFound || res.Event != "send.abort" || res.Direction != debuglog.DirCentral {
		t.Fatalf("res = %+v, want not_found/send.abort/central", res)
	}
}

// TestDebugCapture_debugInfoFrame pins that an inbound debug.info frame is
// recorded with the dedicated kind and the payload's own event name.
func TestDebugCapture_debugInfoFrame(t *testing.T) {
	s := New(Config{DebugLog: debuglog.New()})
	wsA := mustRegisterBridge(t, s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/a", BridgeInstanceID: "b1"})
	s.cfg.DebugLog.Enable()
	if err := wsA.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameDebugInfo,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.DebugInfoPayload{Source: "manager", Event: "capability.ok", Kind: "send.prompt", SessionID: "S9"}),
	}); err != nil {
		t.Fatal(err)
	}
	var ev debuglog.DebugEvent
	waitFor(t, func() bool {
		for _, e := range s.cfg.DebugLog.List(20) {
			if e.Kind == debuglog.KindDebugInfo {
				ev = e
				return true
			}
		}
		return false
	}, "debug.info capture")
	if ev.Event != "capability.ok" || ev.SessionID != "S9" || ev.Direction != debuglog.DirIn {
		t.Fatalf("ev = %+v, want capability.ok/S9/in", ev)
	}
}
