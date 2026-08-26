package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

func TestServingBridgeArbitrationFirstObservationIsAtomic(t *testing.T) {
	s := New(Config{})
	first := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "first"})
	second := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "second"})

	s.dispatch(first, activeFrame("S1"))
	s.dispatch(second, activeFrame("S1"))

	if got := s.getServingBridge("S1"); got != first {
		t.Fatalf("serving bridge = %v, want first bridge", got)
	}
}

func TestServingBridgeArbitrationNonServingBridgeObservationDoesNotCallback(t *testing.T) {
	active := make(chan string, 2)
	s := New(Config{OnActive: func(p protocol.ActivePayload, _ string) { active <- p.SessionID }})
	servingBridge := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "serving-bridge"})
	candidate := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "candidate"})

	s.dispatch(servingBridge, activeFrame("S1"))
	s.dispatch(candidate, activeFrame("S1"))

	if got := len(active); got != 1 {
		t.Fatalf("OnActive calls = %d, want one serving bridge callback", got)
	}
}

func TestServingBridgeArbitrationDisconnectGraceAndReconnectPreserveServingBridge(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{OwnerDisconnectDebounceSec: 10})
	s.now = func() time.Time { return now }
	servingBridge := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "serving-bridge"})
	reconnect := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "reconnect"})
	s.dispatch(servingBridge, activeFrame("S1"))
	s.clearServingBridge(servingBridge)
	if got := s.getServingBridge("S1"); got != servingBridge {
		t.Fatalf("serving bridge cleared during grace: %v", got)
	}
	s.dispatch(reconnect, activeFrame("S1"))
	if got := s.getServingBridge("S1"); got != servingBridge {
		t.Fatalf("reconnect replaced serving bridge before grace expiry: %v", got)
	}
	now = now.Add(11 * time.Second)
	s.reapServingBridges(now)
	if got := s.getServingBridge("S1"); got != reconnect {
		t.Fatalf("serving bridge after grace = %v, want reconnect", got)
	}
}

func TestServingBridgeArbitrationStableBridgeReconnectCancelsGrace(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{OwnerDisconnectDebounceSec: 10})
	s.now = func() time.Time { return now }
	servingBridge := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeID: "stable", BridgeInstanceID: "old"})
	s.dispatch(servingBridge, activeFrame("S1"))
	s.clearServingBridge(servingBridge)

	reconnect := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeID: "stable", BridgeInstanceID: "new"})
	s.rebindServingBridge(reconnect)

	if got := s.getServingBridge("S1"); got != reconnect {
		t.Fatalf("serving bridge after stable reconnect = %v, want new connection", got)
	}
	s.servingBridgeMu.Lock()
	disconnectedAt := s.servingBridgeStates["S1"].disconnectedAt
	s.servingBridgeMu.Unlock()
	if !disconnectedAt.IsZero() {
		t.Fatalf("disconnectedAt = %v, want cleared", disconnectedAt)
	}

	now = now.Add(11 * time.Second)
	s.reapServingBridges(now)
	if got := s.getServingBridge("S1"); got != reconnect {
		t.Fatalf("serving bridge after reaper = %v, want reconnected bridge", got)
	}
}

func TestServingBridgeArbitrationDeadlineTakeoverAppliesLatestCandidate(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{OwnerDisconnectDebounceSec: 10})
	s.now = func() time.Time { return now }
	servingBridge := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "serving-bridge"})
	candidate := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "candidate"})
	s.dispatch(servingBridge, activeFrame("S1"))
	s.clearServingBridge(servingBridge)
	s.dispatch(candidate, activeFrame("S1"))
	now = now.Add(11 * time.Second)
	s.reapServingBridges(now)
	if got := s.getServingBridge("S1"); got != candidate {
		t.Fatalf("takeover serving bridge = %v, want candidate", got)
	}
}

func TestServingBridgeArbitrationStaleServingBridgeNeedsActiveCandidate(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{OwnerObservationStaleSec: 10})
	s.now = func() time.Time { return now }
	servingBridge := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "serving-bridge"})
	candidate := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "candidate"})
	s.dispatch(servingBridge, activeFrame("S1"))
	now = now.Add(11 * time.Second)
	s.reapServingBridges(now)
	if got := s.getServingBridge("S1"); got != servingBridge {
		t.Fatalf("stale serving bridge without candidate = %v, want serving bridge", got)
	}
	s.dispatch(candidate, activeFrame("S1"))
	now = now.Add(time.Second)
	s.reapServingBridges(now)
	if got := s.getServingBridge("S1"); got != candidate {
		t.Fatalf("stale serving bridge with candidate = %v, want candidate", got)
	}
}

func TestServingBridgeArbitrationSessionSilenceDoesNotTakeover(t *testing.T) {
	now := time.Unix(100, 0)
	s := New(Config{OwnerObservationStaleSec: 10})
	s.now = func() time.Time { return now }
	servingBridge := addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "serving-bridge"})
	addTestBridge(s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, BridgeInstanceID: "silent"})
	s.dispatch(servingBridge, activeFrame("S1"))
	now = now.Add(11 * time.Second)
	s.reapServingBridges(now)
	if got := s.getServingBridge("S1"); got != servingBridge {
		t.Fatalf("silent session serving bridge = %v, want serving bridge", got)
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
