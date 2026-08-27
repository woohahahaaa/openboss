package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

func TestPairedEyeArbitrationFirstObservationIsAtomic(t *testing.T) {
	s := New(Config{})
	first := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "first"})
	second := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "second"})

	s.dispatch(first, activeFrame("S1"))
	s.dispatch(second, activeFrame("S1"))

	if got := s.getPairedEye("S1"); got != first {
		t.Fatalf("paired eye = %v, want first eye", got)
	}
}

func TestPairedEyeArbitrationNonPairedEyeObservationDoesNotCallback(t *testing.T) {
	active := make(chan string, 2)
	s := New(Config{OnActive: func(p protocol.ActivePayload, _ string) { active <- p.SessionID }})
	pairedEye := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "paired-eye"})
	candidate := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "candidate"})

	s.dispatch(pairedEye, activeFrame("S1"))
	s.dispatch(candidate, activeFrame("S1"))

	if got := len(active); got != 1 {
		t.Fatalf("OnActive calls = %d, want one paired eye callback", got)
	}
}

func TestPairedEyeArbitrationDisconnectGraceAndReconnectPreservePairedEye(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{OwnerDisconnectDebounceSec: 10})
	s.now = func() time.Time { return now }
	pairedEye := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "paired-eye"})
	reconnect := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "reconnect"})
	s.dispatch(pairedEye, activeFrame("S1"))
	s.clearPairedEye(pairedEye)
	if got := s.getPairedEye("S1"); got != pairedEye {
		t.Fatalf("paired eye cleared during grace: %v", got)
	}
	s.dispatch(reconnect, activeFrame("S1"))
	if got := s.getPairedEye("S1"); got != pairedEye {
		t.Fatalf("reconnect replaced paired eye before grace expiry: %v", got)
	}
	now = now.Add(11 * time.Second)
	s.reapPairedEyes(now)
	if got := s.getPairedEye("S1"); got != reconnect {
		t.Fatalf("paired eye after grace = %v, want reconnect", got)
	}
}

func TestPairedEyeArbitrationStableEyeReconnectCancelsGrace(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{OwnerDisconnectDebounceSec: 10})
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

	now = now.Add(11 * time.Second)
	s.reapPairedEyes(now)
	if got := s.getPairedEye("S1"); got != reconnect {
		t.Fatalf("paired eye after reaper = %v, want reconnected eye", got)
	}
}

func TestPairedEyeArbitrationDeadlineTakeoverAppliesLatestCandidate(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{OwnerDisconnectDebounceSec: 10})
	s.now = func() time.Time { return now }
	pairedEye := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "paired-eye"})
	candidate := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "candidate"})
	s.dispatch(pairedEye, activeFrame("S1"))
	s.clearPairedEye(pairedEye)
	s.dispatch(candidate, activeFrame("S1"))
	now = now.Add(11 * time.Second)
	s.reapPairedEyes(now)
	if got := s.getPairedEye("S1"); got != candidate {
		t.Fatalf("takeover paired eye = %v, want candidate", got)
	}
}

func TestPairedEyeArbitrationStalePairedEyeNeedsActiveCandidate(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{OwnerObservationStaleSec: 10})
	s.now = func() time.Time { return now }
	pairedEye := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "paired-eye"})
	candidate := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "candidate"})
	s.dispatch(pairedEye, activeFrame("S1"))
	now = now.Add(11 * time.Second)
	s.reapPairedEyes(now)
	if got := s.getPairedEye("S1"); got != pairedEye {
		t.Fatalf("stale paired eye without candidate = %v, want paired eye", got)
	}
	s.dispatch(candidate, activeFrame("S1"))
	now = now.Add(time.Second)
	s.reapPairedEyes(now)
	if got := s.getPairedEye("S1"); got != candidate {
		t.Fatalf("stale paired eye with candidate = %v, want candidate", got)
	}
}

func TestPairedEyeArbitrationSessionSilenceDoesNotTakeover(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{OwnerObservationStaleSec: 10})
	s.now = func() time.Time { return now }
	pairedEye := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "paired-eye"})
	addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeInstanceID: "silent"})
	s.dispatch(pairedEye, activeFrame("S1"))
	now = now.Add(11 * time.Second)
	s.reapPairedEyes(now)
	if got := s.getPairedEye("S1"); got != pairedEye {
		t.Fatalf("silent session paired eye = %v, want paired eye", got)
	}
}

func activeFrame(sessionID string) protocol.Envelope {
	return protocol.Envelope{Type: protocol.FrameEventActive, Payload: mustMarshal(protocol.ActivePayload{SessionID: sessionID})}
}

func addTestEye(s *Server, p protocol.RegisterPayload) *conn {
	c := &conn{agent: p.Agent, register: &p, name: p.EyeInstanceID}
	s.mu.Lock()
	s.active[p.Agent] = append(s.active[p.Agent], c)
	s.selectedProcess[selectionKey(p.Agent, c.location)] = connectionProcessPID(c)
	s.mu.Unlock()
	return c
}
