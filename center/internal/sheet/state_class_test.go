package sheet

import "testing"

// TestStateClassValueStoredWinsAndLegacyFallback pins the class contract: the
// stored (canvas-written) class is the source of truth; an empty class is
// derived from the legacy state name for un-migrated rows only.
func TestStateClassValueStoredWinsAndLegacyFallback(t *testing.T) {
	cases := []struct {
		name  string
		state string
		class string
		want  string
	}{
		{name: "stored class wins over legacy name", state: StateWorking, class: StateClassTerminal, want: StateClassTerminal},
		{name: "renamed state with class", state: "removed", class: StateClassTerminal, want: StateClassTerminal},
		{name: "renamed state as active", state: "running", class: StateClassActive, want: StateClassActive},
		{name: "legacy working", state: StateWorking, want: StateClassActive},
		{name: "legacy subsession working", state: StateSubsessionWorking, want: StateClassWaiting},
		{name: "legacy stopped", state: StateStopped, want: StateClassTerminal},
		{name: "legacy remind failed", state: StateRemindFailed, want: StateClassTerminal},
		{name: "legacy system error", state: StateError, want: StateClassTerminal},
		{name: "legacy deleted", state: StateDeleted, want: StateClassTerminal},
		{name: "legacy archived", state: StateArchived, want: StateClassTerminal},
		{name: "legacy parent archived", state: StateParentArchived, want: StateClassTerminal},
		{name: "legacy sick has no class", state: StateSick, want: ""},
		{name: "unknown renamed state has no class", state: "removed", want: ""},
		{name: "empty state has no class", state: "", want: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			n := &Node{State: tc.state, StateClass: tc.class}
			if got := n.StateClassValue(); got != tc.want {
				t.Fatalf("StateClassValue() = %q, want %q", got, tc.want)
			}
		})
	}
	if got := (*Node)(nil).StateClassValue(); got != "" {
		t.Fatalf("nil node class = %q, want empty", got)
	}
}

// TestStateClassFieldIsExposed pins the sheet-field registration so the sheet
// page can render the class column.
func TestStateClassFieldIsExposed(t *testing.T) {
	for _, f := range SheetFields() {
		if f.Key != "stateClass" {
			continue
		}
		if f.Group != "生命周期" || f.Kind != "text" || f.Desc == "" {
			t.Fatalf("stateClass field metadata = %+v", f)
		}
		return
	}
	t.Fatal("SheetFields does not expose stateClass")
}

// TestRemoveFinishedUsesLifecycleClass: purge acts on the class, so a canvas
// that renames its states (or writes terminal on any of them) keeps working
// without a Go change; legacy rows keep today's behaviour.
func TestRemoveFinishedUsesLifecycleClass(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("renamedTerminal", nil, 1000)
	rt, _ := s.Find("renamedTerminal")
	rt.State = "removed"
	rt.StateClass = StateClassTerminal

	s.UpsertActive("renamedActive", nil, 1000)
	ra, _ := s.Find("renamedActive")
	ra.State = "running"
	ra.StateClass = StateClassActive

	// Legacy rows: state name only, no class.
	s.UpsertActive("legacyWorking", nil, 1000)
	s.UpsertActive("legacySick", nil, 1000)
	ls, _ := s.Find("legacySick")
	ls.State = StateSick

	if !isFinishedState(rt) {
		t.Fatal("terminal-class renamed state must count as finished")
	}
	if isFinishedState(ra) {
		t.Fatal("active-class renamed state must not count as finished")
	}
	if isFinishedState(ls) {
		t.Fatal("legacy sick must not count as finished")
	}

	removed := s.RemoveFinished("")
	if removed != 1 {
		t.Fatalf("RemoveFinished removed %d, want 1 (the terminal-class row)", removed)
	}
	if _, ok := s.Find("renamedTerminal"); ok {
		t.Fatal("terminal-class renamed row survived the purge")
	}
	for _, id := range []string{"renamedActive", "legacyWorking", "legacySick"} {
		if _, ok := s.Find(id); !ok {
			t.Fatalf("%s was purged but must survive", id)
		}
	}
}

// TestRecomputeFrozenAttrsUsesLifecycleClass: a child keeps its parent frozen
// through its class (active/waiting), and a renamed terminal child does not —
// the state label is irrelevant.
func TestRecomputeFrozenAttrsUsesLifecycleClass(t *testing.T) {
	s := New(5, nil)
	s.UpsertActive("p1", nil, 1000)
	s.UpsertActive("c1", []string{"p1"}, 1000)
	c1, _ := s.Find("c1")
	c1.State = "running"
	c1.StateClass = StateClassActive

	s.UpsertActive("p2", nil, 1000)
	s.UpsertActive("c2", []string{"p2"}, 1000)
	c2, _ := s.Find("c2")
	c2.State = "removed"
	c2.StateClass = StateClassTerminal

	s.UpsertActive("p3", nil, 1000)
	s.UpsertActive("c3", []string{"p3"}, 1000) // legacy working child, no class

	s.RecomputeFrozenAttrs()

	if p1, _ := s.Find("p1"); !p1.Frozen {
		t.Fatal("parent of an active-class child must be frozen")
	}
	if p2, _ := s.Find("p2"); p2.Frozen {
		t.Fatal("parent of a terminal-class child must not be frozen")
	}
	if p3, _ := s.Find("p3"); !p3.Frozen {
		t.Fatal("parent of a legacy working child must be frozen")
	}
}
