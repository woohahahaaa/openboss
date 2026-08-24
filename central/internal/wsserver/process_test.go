package wsserver

import (
	"testing"

	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

// Bridges run in-process inside the agent, so the agent process PID is the
// bridge PID; multiple workspaces of one agent share it.
func TestProcessListLockedGroupsByProcessPID(t *testing.T) {
	conns := []*conn{
		{register: &protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/a", BridgeInstanceID: "b1"}},
		{register: &protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/b", BridgeInstanceID: "b2"}},
		{register: &protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 300, ParentProcessId: 9001, Directory: "/c", BridgeInstanceID: "b3"}},
		{register: &protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 0, ParentProcessId: 400, Directory: "/d", BridgeInstanceID: "b4"}},
	}
	procs := processListLocked(conns, "opencode")
	if len(procs) != 3 {
		t.Fatalf("process count = %d, want 3 (two share 100)", len(procs))
	}
	byPID := map[int]int{}
	for _, p := range procs {
		byPID[p.PID] = p.BridgeCount
	}
	if byPID[100] != 2 {
		t.Errorf("process 100 bridge count = %d, want 2", byPID[100])
	}
	if byPID[300] != 1 {
		t.Errorf("process 300 bridge count = %d, want 1", byPID[300])
	}
	if byPID[400] != 1 {
		t.Errorf("fallback process (parent pid) count = %d, want 1", byPID[400])
	}
}

func TestProcessListLockedSortedNewestFirst(t *testing.T) {
	conns := []*conn{
		{register: &protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 1000, BridgeInstanceID: "b1"}},
		{register: &protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 200, ParentProcessId: 2000, BridgeInstanceID: "b2"}},
	}
	procs := processListLocked(conns, "opencode")
	if len(procs) != 2 {
		t.Fatalf("process count = %d, want 2", len(procs))
	}
	if procs[0].PID != 200 {
		t.Errorf("first process = %d, want 200 (highest PID first)", procs[0].PID)
	}
}

func TestProcessListMarksConnectedBridgeLocation(t *testing.T) {
	procs := processListLocked([]*conn{{register: &protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, BridgeInstanceID: "b1"}}}, "opencode")
	if len(procs) != 1 || procs[0].Location != "local" {
		t.Fatalf("process location = %+v, want local connected process", procs)
	}
}

func TestLocationFromRemoteAddrSeparatesLoopbackAndLAN(t *testing.T) {
	for _, tc := range []struct{ addr, want, label string }{
		{"127.0.0.1:1234", "local", "Local"},
		{"[::1]:1234", "local", "Local"},
		{"192.168.1.20:1234", "lan:192.168.1.20", "LAN"},
	} {
		got := locationFromRemoteAddr(tc.addr)
		if got != tc.want {
			t.Errorf("locationFromRemoteAddr(%q) = %q, want %q", tc.addr, got, tc.want)
		}
		if got := locationLabel(got); got != tc.label {
			t.Errorf("locationLabel(%q) = %q, want %q", tc.want, got, tc.label)
		}
	}
}

// Every agent group has a monitored process by default: when nothing was
// explicitly selected, the newest process (highest PID) of the group is
// selected so the UI never shows an unmonitored agent.
func TestSelectedProcessDefaultsToNewestProcess(t *testing.T) {
	s := New(Config{})
	s.mu.Lock()
	s.active["opencode"] = []*conn{
		{location: "local", register: &protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 1000, BridgeInstanceID: "b1"}},
		{location: "local", register: &protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 200, ParentProcessId: 2000, BridgeInstanceID: "b2"}},
	}
	s.mu.Unlock()

	pid, bridges := s.SelectedProcess("opencode")
	if pid != 200 {
		t.Errorf("default selected = %d, want 200 (newest)", pid)
	}
	if len(bridges) != 1 || bridges[0].PID != 200 {
		t.Errorf("bridge list = %+v, want only process 200", bridges)
	}

	if !s.SelectProcess("opencode", 100) {
		t.Fatal("SelectProcess(100) failed")
	}
	pid, _ = s.SelectedProcess("opencode")
	if pid != 100 {
		t.Errorf("selected after switch = %d, want 100", pid)
	}
}

// Clearing a selection falls back to the default: the newest process of the
// group remains monitored.
func TestClearProcessSelectionFallsBackToNewest(t *testing.T) {
	s := New(Config{})
	s.mu.Lock()
	s.active["opencode"] = []*conn{
		{location: "local", register: &protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100}},
		{location: "local", register: &protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 200}},
	}
	s.mu.Unlock()
	if !s.SelectProcess("opencode", 100) {
		t.Fatal("selection failed")
	}
	s.ClearProcessSelection("opencode")
	if pid, _ := s.SelectedProcess("opencode"); pid != 200 {
		t.Fatalf("selected PID = %d, want 200 (newest after clear)", pid)
	}
}
