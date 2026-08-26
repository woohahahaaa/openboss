package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

func TestOwnerArbitrationFirstObservationIsAtomic(t *testing.T) {
	s := New(Config{})
	first := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "first"})
	second := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "second"})

	s.dispatch(first, activeFrame("S1"))
	s.dispatch(second, activeFrame("S1"))

	if got := s.getOwner("S1"); got != first {
		t.Fatalf("owner = %v, want first bridge", got)
	}
}

func TestOwnerArbitrationNonOwnerObservationDoesNotCallback(t *testing.T) {
	active := make(chan string, 2)
	s := New(Config{OnActive: func(p protocol.ActivePayload, _ string) { active <- p.SessionID }})
	owner := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "owner"})
	candidate := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "candidate"})

	s.dispatch(owner, activeFrame("S1"))
	s.dispatch(candidate, activeFrame("S1"))

	if got := len(active); got != 1 {
		t.Fatalf("OnActive calls = %d, want one owner callback", got)
	}
}

func TestOwnerArbitrationDisconnectGraceAndReconnectPreserveOwner(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{OwnerDisconnectDebounceSec: 10})
	s.now = func() time.Time { return now }
	owner := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "owner"})
	reconnect := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "reconnect"})
	s.dispatch(owner, activeFrame("S1"))
	s.clearOwner(owner)
	if got := s.getOwner("S1"); got != owner {
		t.Fatalf("owner cleared during grace: %v", got)
	}
	s.dispatch(reconnect, activeFrame("S1"))
	if got := s.getOwner("S1"); got != owner {
		t.Fatalf("reconnect replaced owner before grace expiry: %v", got)
	}
	now = now.Add(11 * time.Second)
	s.reapOwners(now)
	if got := s.getOwner("S1"); got != reconnect {
		t.Fatalf("owner after grace = %v, want reconnect", got)
	}
}

func TestOwnerArbitrationStableBridgeReconnectCancelsGrace(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{OwnerDisconnectDebounceSec: 10})
	s.now = func() time.Time { return now }
	owner := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeID: "stable", BridgeInstanceID: "old"})
	s.dispatch(owner, activeFrame("S1"))
	s.clearOwner(owner)

	reconnect := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeID: "stable", BridgeInstanceID: "new"})
	s.rebindOwner(reconnect)

	if got := s.getOwner("S1"); got != reconnect {
		t.Fatalf("owner after stable reconnect = %v, want new connection", got)
	}
	s.ownerMu.Lock()
	disconnectedAt := s.ownerStates["S1"].disconnectedAt
	s.ownerMu.Unlock()
	if !disconnectedAt.IsZero() {
		t.Fatalf("disconnectedAt = %v, want cleared", disconnectedAt)
	}

	now = now.Add(11 * time.Second)
	s.reapOwners(now)
	if got := s.getOwner("S1"); got != reconnect {
		t.Fatalf("owner after reaper = %v, want reconnected bridge", got)
	}
}

func TestOwnerArbitrationDeadlineTakeoverAppliesLatestCandidate(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{OwnerDisconnectDebounceSec: 10})
	s.now = func() time.Time { return now }
	owner := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "owner"})
	candidate := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "candidate"})
	s.dispatch(owner, activeFrame("S1"))
	s.clearOwner(owner)
	s.dispatch(candidate, activeFrame("S1"))
	now = now.Add(11 * time.Second)
	s.reapOwners(now)
	if got := s.getOwner("S1"); got != candidate {
		t.Fatalf("takeover owner = %v, want candidate", got)
	}
}

func TestOwnerArbitrationStaleOwnerNeedsActiveCandidate(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{OwnerObservationStaleSec: 10})
	s.now = func() time.Time { return now }
	owner := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "owner"})
	candidate := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "candidate"})
	s.dispatch(owner, activeFrame("S1"))
	now = now.Add(11 * time.Second)
	s.reapOwners(now)
	if got := s.getOwner("S1"); got != owner {
		t.Fatalf("stale owner without candidate = %v, want owner", got)
	}
	s.dispatch(candidate, activeFrame("S1"))
	now = now.Add(time.Second)
	s.reapOwners(now)
	if got := s.getOwner("S1"); got != candidate {
		t.Fatalf("stale owner with candidate = %v, want candidate", got)
	}
}

func TestOwnerArbitrationSessionSilenceDoesNotTakeover(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{OwnerObservationStaleSec: 10})
	s.now = func() time.Time { return now }
	owner := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "owner"})
	addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "silent"})
	s.dispatch(owner, activeFrame("S1"))
	now = now.Add(11 * time.Second)
	s.reapOwners(now)
	if got := s.getOwner("S1"); got != owner {
		t.Fatalf("silent session owner = %v, want owner", got)
	}
}

func activeFrame(sessionID string) protocol.Envelope {
	return protocol.Envelope{Type: protocol.FrameEventActive, Payload: mustMarshal(protocol.ActivePayload{SessionID: sessionID})}
}

func addTestBridge(s *Server, p protocol.RegisterPayload) *conn {
	c := &conn{agent: p.Agent, register: &p, name: p.BridgeInstanceID}
	s.mu.Lock()
	s.active[p.Agent] = append(s.active[p.Agent], c)
	s.selectedProcess[selectionKey(p.Agent, c.location)] = connectionProcessPID(c)
	s.mu.Unlock()
	return c
}
