package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// TestPairedEyeArbitrationLatestObservationWins pins the latest-reporter rule:
// when two eyes of the same agent+host process report the same session, the
// one that reported last is the session's bound eye.
func TestPairedEyeArbitrationLatestObservationWins(t *testing.T) {
	s := New(Config{})
	first := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "first"})
	second := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "second"})

	s.dispatch(first, activeFrame("S1"))
	s.dispatch(second, activeFrame("S1"))

	if got := s.getPairedEye("S1"); got != second {
		t.Fatalf("paired eye = %v, want the latest reporter (second eye)", got)
	}
}

// TestPairedEyeArbitrationLatestObservationTakesOver asserts a takeover by a
// new reporter is a real rebind: the new eye's event is processed and it
// becomes the eye later sends are routed to.
func TestPairedEyeArbitrationLatestObservationTakesOver(t *testing.T) {
	active := make(chan string, 2)
	s := New(Config{OnActive: func(p protocol.ActivePayload, _ string, _ protocol.HostID) { active <- p.SessionID }})
	pairedEye := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "paired-eye"})
	candidate := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "candidate"})

	s.dispatch(pairedEye, activeFrame("S1"))
	s.dispatch(candidate, activeFrame("S1"))

	if got := len(active); got != 2 {
		t.Fatalf("OnActive calls = %d, want both observations processed", got)
	}
	if got := s.getPairedEye("S1"); got != candidate {
		t.Fatalf("paired eye = %v, want the latest reporter (candidate)", got)
	}
}

// TestPairedEyeArbitrationLatestReporterRebindsPair asserts the latest reporter
// takes the pair over even after the former pair's connection was cleared, and
// that the pair still expires when no eye reports again.
func TestPairedEyeArbitrationLatestReporterRebindsPair(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{SessionEyePairTimeoutSec: 10})
	s.now = func() time.Time { return now }
	pairedEye := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "paired-eye"})
	reconnect := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "reconnect"})
	s.dispatch(pairedEye, activeFrame("S1"))
	s.clearPairedEye(pairedEye)
	if got := s.getPairedEye("S1"); got != pairedEye {
		t.Fatalf("paired eye before timeout = %v", got)
	}
	s.dispatch(reconnect, activeFrame("S1"))
	if got := s.getPairedEye("S1"); got != reconnect {
		t.Fatalf("latest reporter did not take over the pair: %v", got)
	}
	now = now.Add(11 * time.Second)
	s.reapPairedEyes(now)
	if got := s.getPairedEye("S1"); got != nil {
		t.Fatalf("paired eye after timeout = %v, want nil", got)
	}
}

func TestPairedEyeArbitrationStableEyeReconnectCancelsGrace(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{SessionEyePairTimeoutSec: 10})
	s.now = func() time.Time { return now }
	pairedEye := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeID: "stable", EyeInstanceID: "old"})
	s.dispatch(pairedEye, activeFrame("S1"))
	s.clearPairedEye(pairedEye)

	reconnect := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeID: "stable", EyeInstanceID: "new"})
	s.rebindPairedEye(reconnect)

	if got := s.getPairedEye("S1"); got != reconnect {
		t.Fatalf("paired eye after stable reconnect = %v, want new connection", got)
	}
	s.pairedEyeMu.Lock()
	disconnectedAt := s.pairedEyeStates["S1"].disconnectedAt
	s.pairedEyeMu.Unlock()
	if !disconnectedAt.IsZero() {
		t.Fatalf("disconnectedAt = %v, want cleared", disconnectedAt)
	}

	if got := s.getPairedEye("S1"); got != reconnect {
		t.Fatalf("paired eye after stable reconnect = %v, want reconnected eye", got)
	}
}

// TestPairedEyeArbitrationTimeoutClearsLatestReporter pins that the latest
// reporter's pair still expires with no further reports: the rebind does not
// reset history in a way that keeps a silent eye paired forever.
func TestPairedEyeArbitrationTimeoutClearsLatestReporter(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{SessionEyePairTimeoutSec: 10})
	s.now = func() time.Time { return now }
	pairedEye := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "paired-eye"})
	candidate := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "candidate"})
	s.dispatch(pairedEye, activeFrame("S1"))
	s.clearPairedEye(pairedEye)
	s.dispatch(candidate, activeFrame("S1"))
	now = now.Add(11 * time.Second)
	s.reapPairedEyes(now)
	if got := s.getPairedEye("S1"); got != nil {
		t.Fatalf("timed out paired eye = %v, want nil", got)
	}
}

func TestPairedEyeArbitrationNextObservationRebindsAfterTimeout(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{SessionEyePairTimeoutSec: 10})
	s.now = func() time.Time { return now }
	pairedEye := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "paired-eye"})
	candidate := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "candidate"})
	s.dispatch(pairedEye, activeFrame("S1"))
	now = now.Add(11 * time.Second)
	s.reapPairedEyes(now)
	if got := s.getPairedEye("S1"); got != nil {
		t.Fatalf("timed out paired eye = %v, want nil", got)
	}
	s.dispatch(candidate, activeFrame("S1"))
	if got := s.getPairedEye("S1"); got != candidate {
		t.Fatalf("next observed paired eye = %v, want candidate", got)
	}
}

func TestPairedEyeArbitrationSessionSilenceExpiresPair(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{SessionEyePairTimeoutSec: 10})
	s.now = func() time.Time { return now }
	pairedEye := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "paired-eye"})
	addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "silent"})
	s.dispatch(pairedEye, activeFrame("S1"))
	now = now.Add(11 * time.Second)
	s.reapPairedEyes(now)
	if got := s.getPairedEye("S1"); got != nil {
		t.Fatalf("silent session paired eye = %v, want nil", got)
	}
}

func activeFrame(sessionID string) protocol.EventEnvelope {
	env := eventEnvelope("opencode", "test-host", protocol.EventAgentTextOutput, protocol.ActiveTextDetail{})
	env.SessionID = sessionID
	return env
}

func addTestEye(s *Server, p protocol.RegisterPayload) *conn {
	c := &conn{agent: p.Agent, register: &p, name: p.EyeInstanceID}
	s.mu.Lock()
	s.active[p.Agent] = append(s.active[p.Agent], c)
	s.selectedProcess[selectionKey(p.Agent, c.location)] = connectionProcessPID(c)
	s.mu.Unlock()
	return c
}
