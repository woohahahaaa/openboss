package wsserver

import (
	"testing"

	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

func TestProcessListLockedGroupsByParentPID(t *testing.T) {
	conns := []*conn{
		{register: &protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/a", BridgeInstanceID: "b1"}},
		{register: &protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 200, ParentProcessId: 9000, Directory: "/b", BridgeInstanceID: "b2"}},
		{register: &protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 300, ParentProcessId: 9001, Directory: "/c", BridgeInstanceID: "b3"}},
		{register: &protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 400, ParentProcessId: 0, Directory: "/d", BridgeInstanceID: "b4"}},
	}
	procs := processListLocked(conns, "opencode")
	if len(procs) != 3 {
		t.Fatalf("process count = %d, want 3 (two share 9000)", len(procs))
	}
	byPID := map[int]int{}
	for _, p := range procs {
		byPID[p.ParentPID] = p.BridgeCount
	}
	if byPID[9000] != 2 {
		t.Errorf("parent 9000 bridge count = %d, want 2", byPID[9000])
	}
	if byPID[9001] != 1 {
		t.Errorf("parent 9001 bridge count = %d, want 1", byPID[9001])
	}
	if byPID[400] != 1 {
		t.Errorf("fallback parent (bridge pid) count = %d, want 1", byPID[400])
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
	if procs[0].ParentPID != 2000 {
		t.Errorf("first process = %d, want 2000 (highest PID first)", procs[0].ParentPID)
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
	if pid != 2000 {
		t.Errorf("selected = %d, want 2000 (newest fallback)", pid)
	}
	if len(bridges) != 1 {
		t.Errorf("bridge count = %d, want 1", len(bridges))
	}

	if !s.SelectProcess("opencode", 1000) {
		t.Fatal("SelectProcess(1000) failed")
	}
	pid, _ = s.SelectedProcess("opencode")
	if pid != 1000 {
		t.Errorf("selected after switch = %d, want 1000", pid)
	}
}
