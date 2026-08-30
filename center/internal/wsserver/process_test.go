package wsserver

import (
	"encoding/json"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

func TestEyeSummariesUseStableIDAndCamelCaseJSON(t *testing.T) {
	// Given
	s := New(Config{})
	s.mu.Lock()
	s.active["opencode"] = []*conn{
		{location: "local", register: &protocol.RegisterPayload{
			Agent: "opencode", EyeID: "stable-id", EyeInstanceID: "connection-id",
			HostID: "host-a", GroupingMode: protocol.GroupingModeByProcess,
			EyeProcessId: 100, ParentProcessId: 99, Project: "project", Directory: "/work",
			Version: "v1", StartedAtUnixMs: 123,
		}},
		{location: "local", register: &protocol.RegisterPayload{
			Agent: "opencode", EyeInstanceID: "legacy-connection-id", HostID: "host-a",
			GroupingMode: protocol.GroupingModeByProcess, EyeProcessId: 200,
		}},
	}
	s.mu.Unlock()

	// When
	eyes := s.ActiveEyesForAgent("opencode")
	_, selected := s.SelectedProcessInGroup("opencode", "host-a")

	// Then
	if len(eyes) != 2 || eyes[1].EyeID != "stable-id" || eyes[0].EyeID != "legacy-connection-id" {
		t.Fatalf("eye IDs = %+v, want stable ID with legacy fallback", eyes)
	}
	if len(selected) != 1 || selected[0].EyeID != "legacy-connection-id" {
		t.Fatalf("selected eye IDs = %+v, want legacy fallback for selected process", selected)
	}
	encoded, err := json.Marshal(eyes[1])
	if err != nil {
		t.Fatal(err)
	}
	var wire map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &wire); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"agent", "eyeID", "hostID", "groupID", "groupingMode", "pid", "parentPID", "project", "directory", "version", "startedAtMs", "location", "locationLabel"} {
		if _, ok := wire[name]; !ok {
			t.Errorf("wire field %q missing from %s", name, encoded)
		}
	}
	for _, name := range []string{"Agent", "EyeID", "HostID", "GroupID", "GroupingMode", "PID", "ParentPID", "Project", "Directory", "Version", "StartedAtMs", "Location", "LocationLabel"} {
		if _, ok := wire[name]; ok {
			t.Errorf("legacy wire field %q present in %s", name, encoded)
		}
	}
}

func TestActiveEyesForAgentMergesConnectionsWithSameEyeID(t *testing.T) {
	s := New(Config{})
	s.mu.Lock()
	s.active["workbuddy"] = []*conn{
		{location: "local", register: &protocol.RegisterPayload{Agent: "workbuddy", EyeID: "host_-1_-1", EyeInstanceID: "instance", HostID: "host", GroupingMode: protocol.GroupingModeByHost, Directory: "/old"}},
		{location: "local", register: &protocol.RegisterPayload{Agent: "workbuddy", EyeID: "host_-1_-1", EyeInstanceID: "instance", HostID: "host", GroupingMode: protocol.GroupingModeByHost, Directory: "/new"}},
	}
	s.mu.Unlock()

	eyes := s.ActiveEyesForAgent("workbuddy")
	if len(eyes) != 1 {
		t.Fatalf("eye count = %d, want one merged row: %+v", len(eyes), eyes)
	}
}

// Eyes run in-process inside the agent, so the agent process PID is the
// eye PID; multiple workspaces of one agent share it.
func TestProcessListLockedGroupsByProcessPID(t *testing.T) {
	conns := []*conn{
		{register: &protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1"}},
		{register: &protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "b2"}},
		{register: &protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 300, ParentProcessId: 9001, Directory: "/c", EyeInstanceID: "b3"}},
		{register: &protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 0, ParentProcessId: 400, Directory: "/d", EyeInstanceID: "b4"}},
	}
	procs := processListLocked(conns, "opencode")
	if len(procs) != 3 {
		t.Fatalf("process count = %d, want 3 (two share 100)", len(procs))
	}
	byPID := map[int]int{}
	for _, p := range procs {
		byPID[p.PID] = p.EyeCount
	}
	if byPID[100] != 2 {
		t.Errorf("process 100 eye count = %d, want 2", byPID[100])
	}
	if byPID[300] != 1 {
		t.Errorf("process 300 eye count = %d, want 1", byPID[300])
	}
	if byPID[400] != 1 {
		t.Errorf("fallback process (parent pid) count = %d, want 1", byPID[400])
	}
}

func TestProcessListLockedSortedNewestFirst(t *testing.T) {
	conns := []*conn{
		{register: &protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 1000, EyeInstanceID: "b1"}},
		{register: &protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 200, ParentProcessId: 2000, EyeInstanceID: "b2"}},
	}
	procs := processListLocked(conns, "opencode")
	if len(procs) != 2 {
		t.Fatalf("process count = %d, want 2", len(procs))
	}
	if procs[0].PID != 200 {
		t.Errorf("first process = %d, want 200 (highest PID first)", procs[0].PID)
	}
}

func TestProcessListMarksConnectedEyeLocation(t *testing.T) {
	procs := processListLocked([]*conn{{register: &protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, EyeInstanceID: "b1"}}}, "opencode")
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
		{location: "local", register: &protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 1000, EyeInstanceID: "b1"}},
		{location: "local", register: &protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 200, ParentProcessId: 2000, EyeInstanceID: "b2"}},
	}
	s.mu.Unlock()

	pid, eyes := s.SelectedProcess("opencode")
	if pid != 200 {
		t.Errorf("default selected = %d, want 200 (newest)", pid)
	}
	if len(eyes) != 1 || eyes[0].PID != 200 {
		t.Errorf("eye list = %+v, want only process 200", eyes)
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
		{location: "local", register: &protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100}},
		{location: "local", register: &protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 200}},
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

func TestByHostEyesShareOneRuntimeAndIgnoreEyePIDs(t *testing.T) {
	// Given
	s := New(Config{})
	s.mu.Lock()
	s.active["chatgpt"] = []*conn{
		{location: "lan:10.0.0.2", register: &protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-a", EyeID: "a-1", EyeProcessId: 10, GroupingMode: protocol.GroupingModeByHost}},
		{location: "lan:10.0.0.2", register: &protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-a", EyeID: "a-2", EyeProcessId: 20, GroupingMode: protocol.GroupingModeByHost}},
	}
	s.mu.Unlock()

	// When
	processes := s.ActiveProcesses("chatgpt")
	selected, eyes := s.SelectedProcessInGroup("chatgpt", "host-a")

	// Then
	if len(processes) != 1 || processes[0].EyeCount != 2 {
		t.Fatalf("host runtimes = %+v, want one runtime with two eyes", processes)
	}
	if selected != 0 || len(eyes) != 2 {
		t.Fatalf("by-host selection = pid %d, eyes %+v; want no PID and both eyes", selected, eyes)
	}
	if !s.SelectProcessInGroup("chatgpt", "host-a", 999) {
		t.Fatal("by-host selection must not require an eye PID")
	}
}

func TestAgentGroupingKeepsOpenCodeProcessesAndHostsIndependent(t *testing.T) {
	// Given
	s := New(Config{})
	s.mu.Lock()
	s.active["opencode"] = []*conn{
		{location: "lan:10.0.0.2", register: &protocol.RegisterPayload{Agent: "opencode", HostID: "host-a", EyeProcessId: 10, GroupingMode: protocol.GroupingModeByProcess}},
		{location: "lan:10.0.0.3", register: &protocol.RegisterPayload{Agent: "opencode", HostID: "host-b", EyeProcessId: 10, GroupingMode: protocol.GroupingModeByProcess}},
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

func TestRegistrationGroupingUsesCenterPolicy(t *testing.T) {
	legacy := protocol.RegisterPayload{Agent: "chatgpt"}
	if got := normalizeRegistrationGrouping(legacy); got.GroupingMode != protocol.GroupingModeByHost {
		t.Fatalf("legacy grouping = %q, want by_host", got.GroupingMode)
	}
	// A declared mode wins over the agent policy (modern bundles declare
	// by_host; explicit by_process is preserved for pid-based routing).
	byHost := protocol.RegisterPayload{Agent: "opencode", GroupingMode: protocol.GroupingModeByHost}
	if got := normalizeRegistrationGrouping(byHost); got.GroupingMode != protocol.GroupingModeByHost {
		t.Fatalf("declared by_host = %q, want by_host", got.GroupingMode)
	}
	byProcess := protocol.RegisterPayload{Agent: "chatgpt", GroupingMode: protocol.GroupingModeByProcess}
	if got := normalizeRegistrationGrouping(byProcess); got.GroupingMode != protocol.GroupingModeByProcess {
		t.Fatalf("declared by_process = %q, want by_process", got.GroupingMode)
	}
	// opencode now defaults to the by_host policy when undeclared.
	oc := protocol.RegisterPayload{Agent: "opencode"}
	if got := normalizeRegistrationGrouping(oc); got.GroupingMode != protocol.GroupingModeByHost {
		t.Fatalf("opencode undefined grouping = %q, want by_host", got.GroupingMode)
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
