package wsserver

import (
	"encoding/json"
	"testing"

	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

func TestBridgeSummariesUseStableIDAndCamelCaseJSON(t *testing.T) {
	// Given
	s := New(Config{})
	s.mu.Lock()
	s.active["opencode"] = []*conn{
		{location: "local", register: &protocol.RegisterPayload{
			Agent: "opencode", BridgeID: "stable-id", BridgeInstanceID: "connection-id",
			HostID: "host-a", GroupingMode: protocol.GroupingModeByProcess,
			BridgeProcessId: 100, ParentProcessId: 99, Project: "project", Directory: "/work",
			Version: "v1", StartedAtUnixMs: 123,
		}},
		{location: "local", register: &protocol.RegisterPayload{
			Agent: "opencode", BridgeInstanceID: "legacy-connection-id", HostID: "host-a",
			GroupingMode: protocol.GroupingModeByProcess, BridgeProcessId: 200,
		}},
	}
	s.mu.Unlock()

	// When
	bridges := s.ActiveBridgesForAgent("opencode")
	_, selected := s.SelectedProcessInGroup("opencode", "host-a")

	// Then
	if len(bridges) != 2 || bridges[1].BridgeID != "stable-id" || bridges[0].BridgeID != "legacy-connection-id" {
		t.Fatalf("bridge IDs = %+v, want stable ID with legacy fallback", bridges)
	}
	if len(selected) != 1 || selected[0].BridgeID != "legacy-connection-id" {
		t.Fatalf("selected bridge IDs = %+v, want legacy fallback for selected process", selected)
	}
	encoded, err := json.Marshal(bridges[1])
	if err != nil {
		t.Fatal(err)
	}
	var wire map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &wire); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"agent", "bridgeID", "hostID", "groupID", "groupingMode", "pid", "parentPID", "project", "directory", "version", "startedAtMs", "location", "locationLabel"} {
		if _, ok := wire[name]; !ok {
			t.Errorf("wire field %q missing from %s", name, encoded)
		}
	}
	for _, name := range []string{"Agent", "BridgeID", "HostID", "GroupID", "GroupingMode", "PID", "ParentPID", "Project", "Directory", "Version", "StartedAtMs", "Location", "LocationLabel"} {
		if _, ok := wire[name]; ok {
			t.Errorf("legacy wire field %q present in %s", name, encoded)
		}
	}
}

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

func TestByHostBridgesShareOneRuntimeAndIgnoreBridgePIDs(t *testing.T) {
	// Given
	s := New(Config{})
	s.mu.Lock()
	s.active["chatgpt"] = []*conn{
		{location: "lan:10.0.0.2", register: &protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-a", BridgeID: "a-1", BridgeProcessId: 10, GroupingMode: protocol.GroupingModeByHost}},
		{location: "lan:10.0.0.2", register: &protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-a", BridgeID: "a-2", BridgeProcessId: 20, GroupingMode: protocol.GroupingModeByHost}},
	}
	s.mu.Unlock()

	// When
	processes := s.ActiveProcesses("chatgpt")
	selected, bridges := s.SelectedProcessInGroup("chatgpt", "host-a")

	// Then
	if len(processes) != 1 || processes[0].BridgeCount != 2 {
		t.Fatalf("host runtimes = %+v, want one runtime with two bridges", processes)
	}
	if selected != 0 || len(bridges) != 2 {
		t.Fatalf("by-host selection = pid %d, bridges %+v; want no PID and both bridges", selected, bridges)
	}
	if !s.SelectProcessInGroup("chatgpt", "host-a", 999) {
		t.Fatal("by-host selection must not require a bridge PID")
	}
}

func TestAgentGroupingKeepsOpenCodeProcessesAndHostsIndependent(t *testing.T) {
	// Given
	s := New(Config{})
	s.mu.Lock()
	s.active["opencode"] = []*conn{
		{location: "lan:10.0.0.2", register: &protocol.RegisterPayload{Agent: "opencode", HostID: "host-a", BridgeProcessId: 10, GroupingMode: protocol.GroupingModeByProcess}},
		{location: "lan:10.0.0.3", register: &protocol.RegisterPayload{Agent: "opencode", HostID: "host-b", BridgeProcessId: 10, GroupingMode: protocol.GroupingModeByProcess}},
	}
	s.mu.Unlock()

	// When
	processes := s.ActiveProcesses("opencode")
	selectedA := s.SelectProcessInGroup("opencode", "host-a", 10)
	selectedB := s.SelectProcessInGroup("opencode", "host-b", 10)

	// Then
	if len(processes) != 2 {
		t.Fatalf("OpenCode runtimes = %+v, want process per host", processes)
	}
	if !selectedA || !selectedB {
		t.Fatalf("host selections = %v, %v; want both independent", selectedA, selectedB)
	}
}

func TestSelectionKeyPreservesExactLANHost(t *testing.T) {
	if got, want := selectionKey("opencode", "lan:10.0.0.2"), "opencode\x00lan:10.0.0.2"; got != want {
		t.Fatalf("selection key = %q, want %q", got, want)
	}
}

func TestRegistrationGroupingUsesCentralPolicy(t *testing.T) {
	legacy := protocol.RegisterPayload{Agent: "chatgpt"}
	if got := normalizeRegistrationGrouping(legacy); got.GroupingMode != protocol.GroupingModeByHost {
		t.Fatalf("legacy grouping = %q, want by_host", got.GroupingMode)
	}
	mismatch := protocol.RegisterPayload{Agent: "chatgpt", GroupingMode: protocol.GroupingModeByProcess}
	if got := normalizeRegistrationGrouping(mismatch); got.GroupingMode != protocol.GroupingModeByHost {
		t.Fatalf("mismatched grouping = %q, want Central policy", got.GroupingMode)
	}
}

func TestActiveRuntimeGroupsPreserveLANHostIdentity(t *testing.T) {
	// Given
	s := New(Config{})
	s.mu.Lock()
	s.active["chatgpt"] = []*conn{
		{location: "lan:10.0.0.2", register: &protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-a", GroupingMode: protocol.GroupingModeByHost}},
		{location: "lan:10.0.0.3", register: &protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-b", GroupingMode: protocol.GroupingModeByHost}},
	}
	s.mu.Unlock()

	// When
	groups := s.ActiveRuntimeGroups("chatgpt")

	// Then
	if len(groups) != 2 {
		t.Fatalf("runtime groups = %+v, want exact per-host groups", groups)
	}
}
