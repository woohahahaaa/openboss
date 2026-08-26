package wsserver

import (
	"sync"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

func ptr(value int) *int { return &value }

func TestBindSessionSource_binds_only_registered_bridge_with_complete_identity(t *testing.T) {
	// Given
	s := New(Config{})
	wrong := addTestBridge(s, protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-1", BridgeID: "host-1_100_200", BridgePID: 100, BridgeStartedAtMs: 200})
	want := addTestBridge(s, protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-1", BridgeID: "host-1_101_201", BridgePID: 101, BridgeStartedAtMs: 201, AgentProcessPID: ptr(777)})
	source := protocol.HookSource{HostID: "host-1", BridgeID: "host-1_101_201", BridgePID: 101, BridgeStartedAtMs: 201, AgentProcessPID: ptr(777)}

	// When
	bound := s.BindSessionSource("session-1", "chatgpt", source)

	// Then
	if !bound {
		t.Fatal("complete registered source must bind")
	}
	if got := s.getServingBridge("session-1"); got != want || got == wrong {
		t.Fatalf("serving bridge = %v, want exact registered bridge", got)
	}
}

func TestBindSessionSource_disconnectGraceReplaysCandidate(t *testing.T) {
	// Given
	now := time.Unix(100, 0)
	active := make(chan string, 1)
	s := New(Config{OwnerDisconnectDebounceSec: 10, OnActive: func(p protocol.ActivePayload, _ string) { active <- p.SessionID }})
	s.now = func() time.Time { return now }
	servingBridge := addTestBridge(s, protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-1", BridgeID: "host-1_101_201", BridgePID: 101, BridgeStartedAtMs: 201, BridgeProcessId: 10, BridgeInstanceID: "serving-bridge"})
	candidate := addTestBridge(s, protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-1", BridgeID: "host-1_102_202", BridgePID: 102, BridgeStartedAtMs: 202, BridgeProcessId: 10, BridgeInstanceID: "candidate"})
	if !s.SelectProcessInGroup("chatgpt", "host-1", 10) {
		t.Fatal("chatgpt host must be selectable")
	}
	source := protocol.HookSource{HostID: "host-1", BridgeID: "host-1_101_201", BridgePID: 101, BridgeStartedAtMs: 201}
	if !s.BindSessionSource("session-1", "chatgpt", source) {
		t.Fatal("hook source must bind")
	}

	// When
	s.clearServingBridge(servingBridge)
	s.dispatch(candidate, activeFrame("session-1"))
	now = now.Add(11 * time.Second)
	s.reapServingBridges(now)

	// Then
	if got := s.getServingBridge("session-1"); got != candidate {
		t.Fatalf("serving bridge after hook disconnect grace = %v, want candidate", got)
	}
	if got := <-active; got != "session-1" {
		t.Fatalf("replayed candidate = %q, want session-1", got)
	}
}

func TestBindSessionSource_stableReconnectCancelsGrace(t *testing.T) {
	// Given
	now := time.Unix(100, 0)
	s := New(Config{OwnerDisconnectDebounceSec: 10})
	s.now = func() time.Time { return now }
	servingBridge := addTestBridge(s, protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-1", BridgeID: "host-1_101_201", BridgePID: 101, BridgeStartedAtMs: 201, BridgeProcessId: 10, BridgeInstanceID: "old"})
	if !s.SelectProcessInGroup("chatgpt", "host-1", 10) {
		t.Fatal("chatgpt host must be selectable")
	}
	source := protocol.HookSource{HostID: "host-1", BridgeID: "host-1_101_201", BridgePID: 101, BridgeStartedAtMs: 201}
	if !s.BindSessionSource("session-1", "chatgpt", source) {
		t.Fatal("hook source must bind")
	}
	s.clearServingBridge(servingBridge)
	reconnect := addTestBridge(s, protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-1", BridgeID: "host-1_101_201", BridgePID: 101, BridgeStartedAtMs: 201, BridgeProcessId: 10, BridgeInstanceID: "new"})

	// When
	s.rebindServingBridge(reconnect)
	now = now.Add(11 * time.Second)
	s.reapServingBridges(now)

	// Then
	if got := s.getServingBridge("session-1"); got != reconnect {
		t.Fatalf("serving bridge after stable reconnect = %v, want reconnect", got)
	}
}

func TestServingBridgeArbitration_concurrentReapBindAndSelectionCompletes(t *testing.T) {
	// Given
	s := New(Config{})
	now := time.Unix(100, 0)
	servingBridge := addTestBridge(s, protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-1", BridgeID: "host-1_101_201", BridgePID: 101, BridgeStartedAtMs: 201, BridgeProcessId: 10, BridgeInstanceID: "serving-bridge"})
	s.observe("session-1", servingBridge, observedEvent{kind: protocol.FrameEventActive, active: protocol.ActivePayload{SessionID: "session-1"}})
	source := protocol.HookSource{HostID: "host-1", BridgeID: "host-1_101_201", BridgePID: 101, BridgeStartedAtMs: 201}
	start := make(chan struct{})
	var workers sync.WaitGroup
	workers.Add(3)

	// When
	go func() {
		defer workers.Done()
		<-start
		for range 100 {
			s.reapServingBridges(now)
		}
	}()
	go func() {
		defer workers.Done()
		<-start
		for range 100 {
			s.BindSessionSource("session-1", "chatgpt", source)
		}
	}()
	go func() {
		defer workers.Done()
		<-start
		for range 100 {
			s.SelectProcessInGroup("chatgpt", "host-1", 10)
		}
	}()
	close(start)
	workers.Wait()
}

func TestBindSessionSource_rejects_unregistered_identity(t *testing.T) {
	// Given
	s := New(Config{})
	addTestBridge(s, protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-1", BridgeID: "host-1_100_200", BridgePID: 100, BridgeStartedAtMs: 200})
	source := protocol.HookSource{HostID: "host-1", BridgeID: "host-1_101_201", BridgePID: 101, BridgeStartedAtMs: 201}

	// When
	bound := s.BindSessionSource("session-1", "chatgpt", source)

	// Then
	if bound || s.getServingBridge("session-1") != nil {
		t.Fatal("unregistered hook identity must not select an arbitrary bridge")
	}
}
