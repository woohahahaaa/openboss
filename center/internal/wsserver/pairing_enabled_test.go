package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// TestPairingDisabled_observationStillRecords asserts that with PairingEnabled
// reporting false for an agent, observe() still records the last-communication
// pairing (the UI's per-eye session lists read it) while ROUTING ignores the
// record: sends go by the attributed agent, never gated on the pair.
func TestPairingDisabled_observationStillRecords(t *testing.T) {
	now := time.Unix(100, 0)
	active := make(chan string, 2)
	s := New(Config{
		SessionEyePairTimeoutSec: 60,
		PairingEnabled:           func(agent string) bool { return agent != "opencode" },
		OnActive:                 func(p protocol.ActivePayload, _ string, _ protocol.HostID) { active <- p.SessionID },
	})
	s.now = func() time.Time { return now }

	eye := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "e1"})
	s.dispatch(eye, activeFrame("S1"))

	// Event must still be processed (routing keeps working).
	select {
	case got := <-active:
		if got != "S1" {
			t.Fatalf("OnActive session = %q, want S1", got)
		}
	case <-time.After(time.Second):
		t.Fatal("OnActive not fired for pairing-disabled agent")
	}
	// The last-communication record IS the pairing: the observation claims.
	if got := s.getPairedEye("S1"); got != eye {
		t.Fatalf("paired eye = %v, want the observing eye (record kept)", got)
	}
	// The per-eye session list the UI reads must expose the session.
	summaries := s.PairedSessionsForAgent("opencode")
	found := false
	for _, item := range summaries {
		for _, id := range item.SessionIDs {
			if id == "S1" {
				found = true
			}
		}
	}
	if !found {
		t.Fatalf("PairedSessionsForAgent lost S1 — UI session list would be empty")
	}
	// Routing attribution is kept so delivery can always find an eye.
	if got := s.sessionAgentFor("S1"); got != "opencode" {
		t.Fatalf("sessionAgent = %q, want opencode (attribution kept)", got)
	}
}

// TestPairingDisabled_routeByAttributedAgent asserts that with pairing off,
// SendToPairedEye still reaches a live eye of the session's attributed agent
// (agent-attribution fallback), even for an agent that normally keeps the
// strict pairing gate.
func TestPairingDisabled_routeByAttributedAgent(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{
		SessionEyePairTimeoutSec: 60,
		PairingEnabled:           func(string) bool { return false },
	})
	s.now = func() time.Time { return now }

	ws := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeInstanceID: "r1", EyeProcessId: 10})
	s.SetSessionAgent("S1", "opencode")

	if err := s.SendToPairedEye("S1", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", Type: "test", Content: "hi"}); err != nil {
		t.Fatalf("SendToPairedEye with pairing disabled = %v, want nil (agent fallback)", err)
	}
	if got := readFrame(t, ws, "opencode eye"); got.Type != protocol.FrameSendMessage {
		t.Fatalf("delivered frame type = %q, want send message", got.Type)
	}
}

// TestPairingDisabled_acceptsSiblingConnection asserts that with the per-agent
// pair mode OFF, receive is as unconstrained as send: an event observed on a
// connection that is not the session's claimed eye must still be processed
// (the boss_stop frame a sibling sends must not be dropped silently).
func TestPairingDisabled_acceptsSiblingConnection(t *testing.T) {
	now := time.Unix(100, 0)
	active := make(chan string, 4)
	s := New(Config{
		SessionEyePairTimeoutSec: 60,
		PairingEnabled:           func(string) bool { return false },
		OnActive:                 func(p protocol.ActivePayload, _ string, _ protocol.HostID) { active <- p.SessionID },
	})
	s.now = func() time.Time { return now }

	eye1 := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "e1"})
	eye2 := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "e2"})
	s.dispatch(eye1, activeFrame("S1"))
	s.dispatch(eye2, activeFrame("S1"))

	for i := 0; i < 2; i++ {
		select {
		case got := <-active:
			if got != "S1" {
				t.Fatalf("OnActive session = %q, want S1", got)
			}
		case <-time.After(time.Second):
			t.Fatalf("OnActive calls = %d, want 2 (pairing disabled accepts every eye)", i)
		}
	}
}

// TestPairingEnabled_defaultKeepsLegacyPairing asserts nil PairingEnabled keeps
// the legacy claim-on-first-observation behaviour byte-for-byte.
func TestPairingEnabled_defaultKeepsLegacyPairing(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{SessionEyePairTimeoutSec: 60})
	s.now = func() time.Time { return now }

	eye := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "e1"})
	s.dispatch(eye, activeFrame("S1"))
	if got := s.getPairedEye("S1"); got != eye {
		t.Fatalf("paired eye = %v, want claimed eye when PairingEnabled nil", got)
	}
}
