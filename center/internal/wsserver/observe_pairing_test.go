package wsserver

// Observe-pairing tests: hosts outside the pairing whitelist
// (eyeconnect.SupportsPairing) must keep their last-communication records
// (UI session lists) but must never claim a "专属 Eye" or emit paired_eye_*
// lifecycle events. Hosts on the whitelist keep the historical behaviour.

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// TestObserveNonPairingAgentKeepsRecordsWithoutClaiming asserts a workbuddy
// session observation updates the latestByEye record (UI session lists) but
// does not claim a paired eye and does not fire paired_eye_claimed. The
// event must still be processed (created = visible in Center).
func TestObserveNonPairingAgentKeepsRecordsWithoutClaiming(t *testing.T) {
	s := New(Config{})
	gotActive := make(chan bool, 1)
	s.cfg.OnActive = func(p protocol.ActivePayload, agent string, host protocol.HostID) {
		if p.SessionID == "S1" {
			gotActive <- true
		}
	}
	ws := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "workbuddy", EyeProcessId: 100, ParentProcessId: 200, Directory: "/wb", EyeInstanceID: "wb-eye"})
	if !selectTestEye(s, "workbuddy", 100) {
		t.Fatal("selection failed")
	}

	// An observed event (agent text output) for S1.
	writeEventWorkbuddy(t, ws, protocol.EventAgentTextOutput, "S1", protocol.ActiveTextDetail{})
	time.Sleep(150 * time.Millisecond) // let the async readLoop record the observation

	// The event must have been processed (workbuddy session visible in Center).
	select {
	case <-gotActive:
	default:
		t.Fatal("OnActive not called: non-pairing session was not processed")
	}

	// Record exists: UI session lists keep working.
	recorded := false
	s.pairedEyeMu.Lock()
	state := s.pairedEyeStates["S1"]
	if state != nil {
		if _, ok := state.latestByEye[s.active["workbuddy"][0]]; ok {
			recorded = true
		}
	}
	s.pairedEyeMu.Unlock()
	if !recorded {
		t.Fatal("latestByEye observation not recorded for non-pairing host")
	}

	// No paired eye claimed.
	if eye := s.getPairedEye("S1"); eye != nil {
		t.Fatalf("non-pairing host claimed a paired eye: %v", eye)
	}

	// Sending to the session must still find the eye (agent-attributed routing).
	if err := s.SendToAgent("workbuddy", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", Type: "reminder", Content: "hi"}); err != nil {
		t.Fatalf("SendToAgent for non-pairing host: %v", err)
	}
	got := readFrame(t, ws, "workbuddy session route")
	if got.Type != protocol.FrameSendMessage {
		t.Fatalf("frame type = %q, want send.message", got.Type)
	}
}

// TestObservePairingAgentStillClaims asserts opencode (pairing whitelist)
// keeps claiming the paired eye and firing paired_eye_claimed.
func TestObservePairingAgentStillClaims(t *testing.T) {
	s := New(Config{})
	ws := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 200, Directory: "/o", EyeInstanceID: "oc-eye"})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}

	writeEvent(t, ws, protocol.EventAgentTextOutput, "S1", protocol.ActiveTextDetail{})
	time.Sleep(150 * time.Millisecond)

	if eye := s.getPairedEye("S1"); eye == nil {
		t.Fatal("pairing host did not claim a paired eye")
	}
}

func writeEventWorkbuddy(t *testing.T, ws interface{ WriteJSON(any) error }, eventType, sessionID string, detail any) {
	t.Helper()
	env := eventEnvelope("workbuddy", testStampedHost, eventType, detail)
	env.SessionID = sessionID
	if err := ws.WriteJSON(env); err != nil {
		t.Fatalf("write %s: %v", eventType, err)
	}
}