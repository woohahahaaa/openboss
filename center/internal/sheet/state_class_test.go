package sheet

import "testing"

// TestStateClassValueStoredOnly pins the class contract: the stored
// (canvas-written) class is the single source of truth; an empty class stays
// empty for every state name — Go no longer maps names to classes (the canvas
// 1s sweep backfills un-classed rows from its own lists).
func TestStateClassValueStoredOnly(t *testing.T) {
	cases := []struct {
		name  string
		state string
		class string
		want  string
	}{
		{name: "stored class wins over legacy name", state: "working", class: StateClassTerminal, want: StateClassTerminal},
		{name: "renamed state with class", state: "removed", class: StateClassTerminal, want: StateClassTerminal},
		{name: "renamed state as active", state: "running", class: StateClassActive, want: StateClassActive},
		{name: "un-classed working derives nothing", state: "working", want: ""},
		{name: "un-classed subsession working derives nothing", state: "subsession_working", want: ""},
		{name: "un-classed stopped derives nothing", state: "stopped", want: ""},
		{name: "un-classed remind failed derives nothing", state: "remind_failed", want: ""},
		{name: "un-classed system error derives nothing", state: "system_error", want: ""},
		{name: "un-classed deleted derives nothing", state: "deleted", want: ""},
		{name: "un-classed archived derives nothing", state: "archived", want: ""},
		{name: "un-classed parent archived derives nothing", state: "parent_archived", want: ""},
		{name: "classless sick stays classless", state: "sick", want: ""},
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

// TestLifecycleClassReadersUseClassNotName pins the two readers that still
// consume the class: quiet-deadline eligibility (only `active` rows are
// remindable) and child liveness for freezing (`active` / `waiting` rows keep
// their parent frozen). Cleanup is NOT a class reader any more — clear-all
// removes every row regardless of state — but a canvas that renames states
// still gets the right behaviour from these two.
func TestLifecycleClassReadersUseClassNotName(t *testing.T) {
	renamedActive := &Node{State: "running", StateClass: StateClassActive}
	if got := renamedActive.StateClassValue(); got != StateClassActive {
		t.Fatalf("renamed active class = %q, want %q", got, StateClassActive)
	}
	if !renamedActive.IsLiveChild() {
		t.Fatal("active-class renamed state must count as a live child")
	}

	renamedWaiting := &Node{State: "waiting_on_children", StateClass: StateClassWaiting}
	if got := renamedWaiting.StateClassValue(); got != StateClassWaiting {
		t.Fatalf("renamed waiting class = %q, want %q", got, StateClassWaiting)
	}
	if !renamedWaiting.IsLiveChild() {
		t.Fatal("waiting-class renamed state must count as a live child")
	}

	renamedTerminal := &Node{State: "removed", StateClass: StateClassTerminal}
	if got := renamedTerminal.StateClassValue(); got != StateClassTerminal {
		t.Fatalf("renamed terminal class = %q, want %q", got, StateClassTerminal)
	}
	if renamedTerminal.IsLiveChild() {
		t.Fatal("terminal-class state must not count as a live child")
	}

	// Un-classed rows carry no liveness: the class is the only input any more
	// (the canvas backfills an empty class from its own state lists).
	unclassedWorking := &Node{State: "working"}
	if unclassedWorking.IsLiveChild() {
		t.Fatal("un-classed working must not count as a live child until the canvas classes it")
	}
	unclassedWaiting := &Node{State: "subsession_working"}
	if unclassedWaiting.IsLiveChild() {
		t.Fatal("un-classed subsession_working must not count as a live child")
	}
	if (&Node{State: "sick"}).IsLiveChild() {
		t.Fatal("sick must not count as a live child")
	}
}
