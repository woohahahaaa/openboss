package wsserver

import (
	"sync"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

func ptr(value int) *int { return &value }

func TestBindSessionSource_binds_only_registered_eye_with_complete_identity(t *testing.T) {
	// Given
	s := New(Config{})
	wrong := addTestEye(s, protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-1", EyeID: "host-1_100_200", EyePID: 100, EyeStartedAtMs: 200})
	want := addTestEye(s, protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-1", EyeID: "host-1_101_201", EyePID: 101, EyeStartedAtMs: 201, AgentProcessPID: ptr(777)})
	source := protocol.HookSource{HostID: "host-1", EyeID: "host-1_101_201", EyePID: 101, EyeStartedAtMs: 201, AgentProcessPID: ptr(777)}

	// When
	bound := s.BindSessionSource("session-1", "chatgpt", source)

	// Then
	if !bound {
		t.Fatal("complete registered source must bind")
	}
	if got := s.getPairedEye("session-1"); got != want || got == wrong {
		t.Fatalf("paired eye = %v, want exact registered eye", got)
	}
}

func TestBindSessionSource_disconnectGraceReplaysCandidate(t *testing.T) {
	// Given
	now := time.Unix(100, 0)
	active := make(chan string, 1)
	s := New(Config{OwnerDisconnectDebounceSec: 10, OnActive: func(p protocol.ActivePayload, _ string) { active <- p.SessionID }})
	s.now = func() time.Time { return now }
	pairedEye := addTestEye(s, protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-1", EyeID: "host-1_101_201", EyePID: 101, EyeStartedAtMs: 201, EyeProcessId: 10, EyeInstanceID: "paired-eye"})
	candidate := addTestEye(s, protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-1", EyeID: "host-1_102_202", EyePID: 102, EyeStartedAtMs: 202, EyeProcessId: 10, EyeInstanceID: "candidate"})
	if !s.SelectProcessInGroup("chatgpt", "host-1", 10) {
		t.Fatal("chatgpt host must be selectable")
	}
	source := protocol.HookSource{HostID: "host-1", EyeID: "host-1_101_201", EyePID: 101, EyeStartedAtMs: 201}
	if !s.BindSessionSource("session-1", "chatgpt", source) {
		t.Fatal("hook source must bind")
	}

	// When
	s.clearPairedEye(pairedEye)
	s.dispatch(candidate, activeFrame("session-1"))
	now = now.Add(11 * time.Second)
	s.reapPairedEyes(now)

	// Then
	if got := s.getPairedEye("session-1"); got != candidate {
		t.Fatalf("paired eye after hook disconnect grace = %v, want candidate", got)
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
	pairedEye := addTestEye(s, protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-1", EyeID: "host-1_101_201", EyePID: 101, EyeStartedAtMs: 201, EyeProcessId: 10, EyeInstanceID: "old"})
	if !s.SelectProcessInGroup("chatgpt", "host-1", 10) {
		t.Fatal("chatgpt host must be selectable")
	}
	source := protocol.HookSource{HostID: "host-1", EyeID: "host-1_101_201", EyePID: 101, EyeStartedAtMs: 201}
	if !s.BindSessionSource("session-1", "chatgpt", source) {
		t.Fatal("hook source must bind")
	}
	s.clearPairedEye(pairedEye)
	reconnect := addTestEye(s, protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-1", EyeID: "host-1_101_201", EyePID: 101, EyeStartedAtMs: 201, EyeProcessId: 10, EyeInstanceID: "new"})

	// When
	s.rebindPairedEye(reconnect)
	now = now.Add(11 * time.Second)
	s.reapPairedEyes(now)

	// Then
	if got := s.getPairedEye("session-1"); got != reconnect {
		t.Fatalf("paired eye after stable reconnect = %v, want reconnect", got)
	}
}

func TestPairedEyeArbitration_concurrentReapBindAndSelectionCompletes(t *testing.T) {
	// Given
	s := New(Config{})
	now := time.Unix(100, 0)
	pairedEye := addTestEye(s, protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-1", EyeID: "host-1_101_201", EyePID: 101, EyeStartedAtMs: 201, EyeProcessId: 10, EyeInstanceID: "paired-eye"})
	s.observe("session-1", pairedEye, observedEvent{kind: protocol.FrameEventActive, active: protocol.ActivePayload{SessionID: "session-1"}})
	source := protocol.HookSource{HostID: "host-1", EyeID: "host-1_101_201", EyePID: 101, EyeStartedAtMs: 201}
	start := make(chan struct{})
	var workers sync.WaitGroup
	workers.Add(3)

	// When
	go func() {
		defer workers.Done()
		<-start
		for range 100 {
			s.reapPairedEyes(now)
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
	addTestEye(s, protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-1", EyeID: "host-1_100_200", EyePID: 100, EyeStartedAtMs: 200})
	source := protocol.HookSource{HostID: "host-1", EyeID: "host-1_101_201", EyePID: 101, EyeStartedAtMs: 201}

	// When
	bound := s.BindSessionSource("session-1", "chatgpt", source)

	// Then
	if bound || s.getPairedEye("session-1") != nil {
		t.Fatal("unregistered hook identity must not select an arbitrary eye")
	}
}
