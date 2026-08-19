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

func TestSelectedProcessFallsBackToNewest(t *testing.T) {
	s := New(Config{})
	s.mu.Lock()
	s.active["opencode"] = []*conn{
		{register: &protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 1000, BridgeInstanceID: "b1"}},
		{register: &protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 200, ParentProcessId: 2000, BridgeInstanceID: "b2"}},
	}
	s.mu.Unlock()

	pid, bridges := s.SelectedProcess("opencode")
	if pid != 200 {
		t.Errorf("selected = %d, want 200 (newest fallback)", pid)
	}
	if len(bridges) != 1 {
		t.Errorf("bridge count = %d, want 1", len(bridges))
	}

	if !s.SelectProcess("opencode", 100) {
		t.Fatal("SelectProcess(100) failed")
	}
	pid, _ = s.SelectedProcess("opencode")
	if pid != 100 {
		t.Errorf("selected after switch = %d, want 100", pid)
	}
}
