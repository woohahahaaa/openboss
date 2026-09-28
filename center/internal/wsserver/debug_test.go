package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/debuglog"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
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
// and it is attributed to the right connection. Event frames whose reporting
// authority moved to the canvas entry node (user_text_input, agent_tool_call,
// …) are excluded — this test uses a heartbeat, which stays wire-captured.
func TestDebugCapture_inboundFrameObservedBeforeSelectionGate(t *testing.T) {
	s := New(Config{DebugLog: debuglog.New("")})
	regA := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1"}
	regB := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 200, ParentProcessId: 9001, Directory: "/b", EyeInstanceID: "b2"}
	wsA := mustRegisterEye(t, s, regA)
	wsB := mustRegisterEye(t, s, regB)
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}

	// b2 is NOT the selected process: business logic ignores this frame, but
	// the capture at the top of dispatch must still observe it.
	env := eventEnvelope("opencode", "test-host", protocol.EventHeartbeat, protocol.HeartbeatDetail{})
	env.SessionID = "S2"
	if err := wsB.WriteJSON(env); err != nil {
		t.Fatal(err)
	}
	var ev debuglog.DebugEvent
	waitFor(t, func() bool {
		for _, e := range s.cfg.DebugLog.List(20) {
			if e.SessionID == "S2" && e.Kind == debuglog.KindFrame {
				ev = e
				return true
			}
		}
		return false
	}, "inbound frame capture from unselected conn")
	if ev.Kind != debuglog.KindFrame || ev.Direction != debuglog.DirIn || ev.Event != protocol.EventHeartbeat {
		t.Fatalf("ev = %+v", ev)
	}
	if ev.Type != debuglog.TypeFrameHeartbeat {
		t.Fatalf("ev.Type = %q, want %q", ev.Type, debuglog.TypeAgentToolCall)
	}
	if ev.EyeID != "b2" || ev.Agent != "opencode" {
		t.Fatalf("conn identity = %+v, want b2/opencode", ev)
	}
	_ = wsA
}

// TestDebugCapture_commandOutAndReceipt pins the minimal chain (Debug.md §6
// items 3-5): a routed reminder is recorded as an outbound command to the
// paired eye, and the eye's ack is recorded as a center success
// result.
func TestDebugCapture_commandOutAndReceipt(t *testing.T) {
	s := New(Config{DebugLog: debuglog.New("")})
	wsA := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1"})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}

	env := eventEnvelope("opencode", "test-host", protocol.EventAgentTextOutput, protocol.ActiveTextDetail{})
	env.SessionID = "S1"
	if err := wsA.WriteJSON(env); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return s.getPairedEye("S1") != nil }, "paired eye established")

	if err := s.SendToPairedEye("S1", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", Type: "reminder", Content: "hi"}); err != nil {
		t.Fatalf("SendToPairedEye: %v", err)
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
	if cmd.Direction != debuglog.DirOut || cmd.Event != "send.message" || cmd.EyeID != "b1" {
		t.Fatalf("cmd = %+v, want out/send.message/b1", cmd)
	}
	if cmd.Type != debuglog.TypeCmdSendMessage || cmd.Detail == "" {
		t.Fatalf("cmd = %+v, want type %q with semantic detail", cmd, debuglog.TypeCmdSendMessage)
	}

	if err := wsA.WriteJSON(eventEnvelope("opencode", "test-host", protocol.EventAck, map[string]any{
		"taskType":      protocol.AckTaskSendMessage,
		"requestID":     "req-1",
		"sessionID":     "S1",
		"taskID":        "req-1",
		"type":          "reminder",
		"eyeInstanceID": "b1",
	})); err != nil {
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
	if res.Direction != debuglog.DirCenter || res.Event != "send.message" {
		t.Fatalf("res = %+v, want center/send.message", res)
	}
	if res.Type != debuglog.TypeResultOk {
		t.Fatalf("res.Type = %q, want %q", res.Type, debuglog.TypeResultOk)
	}
}

// TestDebugCapture_routeNotFound pins that a command routed to a session with
// no paired eye is recorded as a center not-found result.
func TestDebugCapture_routeNotFound(t *testing.T) {
	s := New(Config{DebugLog: debuglog.New("")})
	if err := s.SendToPairedEye("S1", protocol.FrameAbort, protocol.AbortPayload{SessionID: "S1"}); err != ErrNoPairedEye {
		t.Fatalf("SendToPairedEye error = %v, want ErrNoPairedEye", err)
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
	if res.Result != debuglog.ResultNotFound || res.Event != "send.abort" || res.Direction != debuglog.DirCenter {
		t.Fatalf("res = %+v, want not_found/send.abort/center", res)
	}
	if res.Type != debuglog.TypeResultNotFound {
		t.Fatalf("res.Type = %q, want %q", res.Type, debuglog.TypeResultNotFound)
	}
}

// TestDebugCapture_debugInfoFrame pins that an inbound debug.info frame is
// recorded with the dedicated kind and the payload's own event name.
func TestDebugCapture_debugInfoFrame(t *testing.T) {
	s := New(Config{DebugLog: debuglog.New("")})
	wsA := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1"})
	if err := wsA.WriteJSON(eventEnvelope("opencode", "test-host", protocol.EventDebug, protocol.DebugInfoPayload{Source: "manager", Event: "capability.ok", Kind: "send.message", SessionID: "S9"})); err != nil {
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
	if ev.Type != debuglog.TypeDebugInfo {
		t.Fatalf("ev.Type = %q, want %q", ev.Type, debuglog.TypeDebugInfo)
	}
}
