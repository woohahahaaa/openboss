package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// TestSendToAgentWritesOncePerHost pins the agent.md.set/command fan-in: the
// AGENTS.md path is host-global (every eye on one machine reads and writes
// the same file), so a command sent through SendToAgent must reach ONE
// representative eye per host — not every workspace eye of that host, which
// wrote the file N times and flooded the fingerprint state with N acks.
// A second host still receives its own copy (its file is a different one).
func TestSendToAgentWritesOncePerHost(t *testing.T) {
	s := New(Config{})
	// Two workspace eyes of the same host h1, one eye of host h2.
	wsB1 := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1", HostID: protocol.HostID("h1")})
	mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "b2", HostID: protocol.HostID("h1")})
	wsC1 := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 300, ParentProcessId: 9300, Directory: "/c", EyeInstanceID: "c1", HostID: protocol.HostID("h2")})

	if err := s.SendToAgent("opencode", protocol.FrameAgentMdSet, protocol.AgentMdSetPayload{Content: "x", TaskID: "t1"}); err != nil {
		t.Fatalf("SendToAgent: %v", err)
	}
	// Host h1: first-registered eye b1 is the representative; b2 stays silent.
	if got := readFrame(t, wsB1, "host h1 representative b1"); got.Type != protocol.FrameAgentMdSet {
		t.Fatalf("b1 frame type = %q, want agent.md.set", got.Type)
	}
	// Host h2 gets its own copy: its AGENTS.md is a different file.
	if got := readFrame(t, wsC1, "host h2 eye c1"); got.Type != protocol.FrameAgentMdSet {
		t.Fatalf("c1 frame type = %q, want agent.md.set", got.Type)
	}
}

// TestSendToAgentRepresentativeFollowsLiveEye pins that the per-host
// representative tracks liveness: when the first-registered eye of a host
// disconnects, the command flows to the host's remaining eye instead of
// dying with ErrNoPairedEye.
func TestSendToAgentRepresentativeFollowsLiveEye(t *testing.T) {
	s := New(Config{})
	wsB1 := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1", HostID: protocol.HostID("h1")})
	wsB2 := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "b2", HostID: protocol.HostID("h1")})

	_ = wsB1.Close()
	waitUntil(t, 2*time.Second, func() bool { return len(s.active["opencode"]) == 1 }, "b1 still tracked after close")

	if err := s.SendToAgent("opencode", protocol.FrameAgentMdSet, protocol.AgentMdSetPayload{Content: "x", TaskID: "t1"}); err != nil {
		t.Fatalf("SendToAgent after b1 disconnect: %v", err)
	}
	if got := readFrame(t, wsB2, "host h1 remaining eye b2"); got.Type != protocol.FrameAgentMdSet {
		t.Fatalf("b2 frame type = %q, want agent.md.set", got.Type)
	}
}
