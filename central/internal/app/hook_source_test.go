package app

import (
	"testing"

	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

type hookSourceBinderFake struct {
	bound          bool
	boundSessionID string
	boundAgent     string
	boundSource    protocol.HookSource
	directory      string
	agent          string
}

func (f *hookSourceBinderFake) BindSessionSource(sessionID, agent string, source protocol.HookSource) bool {
	f.boundSessionID = sessionID
	f.boundAgent = agent
	f.boundSource = source
	return f.bound
}

func (f *hookSourceBinderFake) SetSessionDir(_ string, directory string) { f.directory = directory }

func (f *hookSourceBinderFake) SetSessionAgent(_ string, agent string) { f.agent = agent }

func TestBindHookSource_binds_complete_registered_identity(t *testing.T) {
	// Given
	binder := &hookSourceBinderFake{bound: true}
	source := protocol.HookSource{
		HostID:            "host-1",
		BridgeID:          "host-1_123_456",
		BridgePID:         123,
		BridgeStartedAtMs: 456,
		AgentProcessPID:   ptr(789),
	}

	// When
	bindHookSource(binder, "session-1", "chatgpt", "/workspace", source)

	// Then
	if binder.boundSessionID != "session-1" || binder.boundAgent != "chatgpt" || binder.boundSource != source {
		t.Fatalf("bound source = %#v, want session and source identity", binder)
	}
	if binder.directory != "" || binder.agent != "" {
		t.Fatalf("complete source must not fall back to arbitrary bridge metadata: %#v", binder)
	}
}

func TestBindHookSource_preserves_legacy_directory_and_agent_fallback(t *testing.T) {
	// Given
	binder := &hookSourceBinderFake{}

	// When
	bindHookSource(binder, "session-1", "chatgpt", "/workspace", protocol.HookSource{})

	// Then
	if binder.boundSessionID != "" {
		t.Fatalf("legacy hook must not attempt source binding: %#v", binder)
	}
	if binder.directory != "/workspace" || binder.agent != "chatgpt" {
		t.Fatalf("legacy fallback = directory %q agent %q, want hook metadata", binder.directory, binder.agent)
	}
}

func TestBindHookSource_does_not_fallback_when_claim_is_unregistered(t *testing.T) {
	// Given
	binder := &hookSourceBinderFake{}
	source := protocol.HookSource{HostID: "host-1", BridgeID: "host-1_123_456", BridgePID: 123, BridgeStartedAtMs: 456}

	// When
	bindHookSource(binder, "session-1", "chatgpt", "/workspace", source)

	// Then
	if binder.directory != "" || binder.agent != "" {
		t.Fatalf("unregistered source must not fall back to arbitrary bridge metadata: %#v", binder)
	}
}

func ptr(value int) *int { return &value }
