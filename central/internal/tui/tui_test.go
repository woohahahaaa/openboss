package tui

import (
	"strings"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/sheet"
	"github.com/woohahahaaa/wogo/central/internal/wsserver"
)

// TestFormatDuration pins the on-screen duration format.
func TestFormatDuration(t *testing.T) {
	cases := []struct {
		sec  int
		want string
	}{
		{0, "0s"},
		{42, "42s"},
		{59, "59s"},
		{60, "1min"},
		{120, "2min"},
		{125, "2min5s"},
		{300, "5min"},
		{301, "5min1s"},
	}
	for _, c := range cases {
		got := formatDuration(c.sec)
		if got != c.want {
			t.Errorf("formatDuration(%d) = %q, want %q", c.sec, got, c.want)
		}
	}
}

// TestNeedsAttention covers the red-flag predicate from the design spec:
// lastActivityAgo >= quietSeconds AND children==0 AND remindedCount<limit.
func TestNeedsAttention(t *testing.T) {
	cases := []struct {
		name string
		n    *sheet.Node
		want bool
	}{
		{
			name: "quiet leaf under cap",
			n:    &sheet.Node{LastActivityAgo: 100, QuietSeconds: 50, ReminderedCount: 0, Children: nil},
			want: true,
		},
		{
			name: "quiet non-leaf",
			n:    &sheet.Node{LastActivityAgo: 100, QuietSeconds: 50, ReminderedCount: 0, Children: []*sheet.Node{{SessionID: "c"}}},
			want: false,
		},
		{
			name: "fresh leaf",
			n:    &sheet.Node{LastActivityAgo: 10, QuietSeconds: 50, ReminderedCount: 0, Children: nil},
			want: false,
		},
		{
			name: "quiet leaf over cap",
			n:    &sheet.Node{LastActivityAgo: 100, QuietSeconds: 50, ReminderedCount: 10, Children: nil},
			want: false,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := needsAttention(c.n); got != c.want {
				t.Errorf("needsAttention() = %v, want %v", got, c.want)
			}
		})
	}
}

// TestFormatNodeText confirms the line contains the key fields and falls back
// to the sessionID when the dynamic name is empty.
func TestFormatNodeText(t *testing.T) {
	n := &sheet.Node{
		SessionID:       "S-1",
		SessionName:     "Build website",
		QuietSeconds:    300,
		LastActivityAgo: 12,
		ReminderedCount: 2,
		LastQueryStatus: "ok",
	}
	line := formatNodeText(n)
	for _, want := range []string{"Build website", "5min", "12s", "2/10", "running"} {
		if !strings.Contains(line, want) {
			t.Errorf("formatNodeText() = %q, missing %q", line, want)
		}
	}

	// Empty name → fall back to ID.
	n2 := &sheet.Node{SessionID: "S-2", QuietSeconds: 60, LastActivityAgo: 5}
	line2 := formatNodeText(n2)
	if !strings.Contains(line2, "S-2") {
		t.Errorf("formatNodeText() = %q, missing sessionID fallback", line2)
	}
}

// TestCountNodes walks a small tree and checks the count.
func TestCountNodes(t *testing.T) {
	tree := []*sheet.Node{
		{
			SessionID: "S1",
			Children: []*sheet.Node{
				{SessionID: "S1-1", Children: []*sheet.Node{
					{SessionID: "S1-1-1"},
				}},
				{SessionID: "S1-2"},
			},
		},
		{SessionID: "S2"},
	}
	if got, want := countNodes(tree), 5; got != want {
		t.Errorf("countNodes() = %d, want %d", got, want)
	}
	if got := countNodes(nil); got != 0 {
		t.Errorf("countNodes(nil) = %d, want 0", got)
	}
}

// TestNewNoPanic is the non-interactive smoke test: constructing the TUI
// must not panic even with no terminal attached. We do not call Run here
// because that would block on a real screen; the build-and-construct path
// is what we want to guard against regressions in.
func TestNewNoPanic(t *testing.T) {
	defer func() {
		if r := recover(); r != nil {
			t.Fatalf("tui.New panicked: %v", r)
		}
	}()
	tui := New(nil)
	if tui == nil {
		t.Fatal("New returned nil")
	}
	if tui.app == nil {
		t.Fatal("tview.Application not constructed")
	}
	if tui.pages == nil {
		t.Fatal("tview.Pages not constructed")
	}
	if tui.bridgesLst == nil {
		t.Fatal("bridges List not constructed")
	}
	if tui.sheetTree == nil {
		t.Fatal("sheet TreeView not constructed")
	}
	if tui.errLog == nil {
		t.Fatal("errLog TextView not constructed")
	}
	if tui.sheetHdr == nil {
		t.Fatal("sheetHdr Button not constructed")
	}
}

// TestProcessPickerState exercises the process-list rendering: empty list,
// then one process, then selection state reflected in the header button.
// We avoid QueueUpdateDraw (which deadlocks without a running app) and
// exercise the underlying state directly.
func TestProcessPickerState(t *testing.T) {
	tui := New(nil)
	tui.nowFn = func() time.Time { return time.Unix(1_000_000, 0) }

	tui.refreshBridges()
	if got := tui.bridgesLst.GetItemCount(); got != 1 {
		t.Errorf("empty processes should render 1 placeholder, got %d", got)
	}
	if main, _ := tui.bridgesLst.GetItemText(0); main != noBridgeText {
		t.Errorf("placeholder text = %q, want %q", main, noBridgeText)
	}

	tui.processes = []wsserver.ProcessSummary{
		{Agent: "opencode", ParentPID: 99999},
		{Agent: "opencode", ParentPID: 12345},
	}
	tui.selectedProcessPID = 12345
	tui.refreshBridges()
	if got := tui.bridgesLst.GetItemCount(); got != 2 {
		t.Errorf("two processes should render 2 items, got %d", got)
	}
	main, _ := tui.bridgesLst.GetItemText(0)
	if !strings.Contains(main, "99999") {
		t.Errorf("first row should be the newest (highest) PID, got %q", main)
	}

	tui.refreshSheet()
	if got := tui.sheetHdr.GetLabel(); got != "opencode (PID: 12345) (+1)" {
		t.Errorf("header label = %q, want %q", got, "opencode (PID: 12345) (+1)")
	}
}

// TestRefreshBridgesPreservesSelection pins the fix for the selection being
// reset to the first row on every refresh: the current item index must survive
// a Clear+AddItem round trip (and be clamped when the list shrinks).
func TestRefreshBridgesPreservesSelection(t *testing.T) {
	tui := New(nil)
	tui.processes = []wsserver.ProcessSummary{
		{Agent: "opencode", ParentPID: 99999},
		{Agent: "opencode", ParentPID: 12345},
		{Agent: "opencode", ParentPID: 1111},
	}
	tui.refreshBridges()

	// Move the selection to the middle row (index 1, PID 12345).
	tui.bridgesLst.SetCurrentItem(1)
	if got := tui.bridgesLst.GetCurrentItem(); got != 1 {
		t.Fatalf("precondition: current item = %d, want 1", got)
	}

	tui.refreshBridges()
	if got := tui.bridgesLst.GetCurrentItem(); got != 1 {
		t.Errorf("selection after refresh = %d, want 1 (not reset to 0)", got)
	}

	// Shrink the list so the saved index is out of range: it must clamp to the
	// last row instead of panicking or resetting.
	tui.processes = []wsserver.ProcessSummary{
		{Agent: "opencode", ParentPID: 99999},
	}
	tui.bridgesLst.SetCurrentItem(1)
	tui.refreshBridges()
	if got := tui.bridgesLst.GetCurrentItem(); got != 0 {
		t.Errorf("selection after shrink = %d, want 0 (clamped)", got)
	}
}

// TestStatusBarButtons pins the focusable status-bar rendering: labels and
// label colors reflect the selected process, version, and bridge version.
func TestStatusBarButtons(t *testing.T) {
	tui := New(nil)

	// No process, no versions.
	tui.refreshBridges()
	if got := tui.statusProcBtn.GetLabel(); got != "opencode (no process)" {
		t.Errorf("proc label = %q, want %q", got, "opencode (no process)")
	}
	if got := tui.statusVerBtn.GetLabel(); got != "wogo central v0.1.2" {
		t.Errorf("version label = %q, want %q", got, "wogo central v0.1.2")
	}
	if got := tui.statusBridgeBtn.GetLabel(); got != "bridge v?" {
		t.Errorf("bridge label = %q, want %q", got, "bridge v?")
	}

	// Selected process with an extra one, and a known opencode version.
	tui.processes = []wsserver.ProcessSummary{
		{Agent: "opencode", ParentPID: 99999},
		{Agent: "opencode", ParentPID: 12345},
	}
	tui.selectedProcessPID = 12345
	tui.versions = map[string]string{"opencode": "1.2.3"}
	tui.refreshBridges()
	if got := tui.statusProcBtn.GetLabel(); got != "opencode (PID: 12345) (+1)" {
		t.Errorf("proc label = %q, want %q", got, "opencode (PID: 12345) (+1)")
	}
	if got := tui.statusBridgeBtn.GetLabel(); got != "bridge v1.2.3" {
		t.Errorf("bridge label = %q, want %q", got, "bridge v1.2.3")
	}
	if got := tui.bridgeVersion(); got != "1.2.3" {
		t.Errorf("bridgeVersion() = %q, want %q", got, "1.2.3")
	}
}

// TestStatusBtnFocusIndex checks that focus tracking reports the button that
// currently holds focus, or -1 when no status button is focused.
func TestStatusBtnFocusIndex(t *testing.T) {
	tui := New(nil)
	if got := tui.statusBtnIndex(); got != -1 {
		t.Errorf("statusBtnIndex() with no focus = %d, want -1", got)
	}
	tui.focusStatusBtn(1)
	if got := tui.statusBtnIndex(); got != 1 {
		t.Errorf("statusBtnIndex() after focusStatusBtn(1) = %d, want 1", got)
	}
	tui.focusStatusBtn(4) // wraps to index 1
	if got := tui.statusBtnIndex(); got != 1 {
		t.Errorf("statusBtnIndex() after focusStatusBtn(4) = %d, want 1", got)
	}
}


func TestStatusLabelMapping(t *testing.T) {
	cases := []struct {
		node sheet.Node
		want string
	}{
		{sheet.Node{LastQueryStatus: "ok"}, "running"},
		{sheet.Node{LastQueryStatus: ""}, "running"},
		{sheet.Node{LastQueryStatus: "not_found"}, "deleted"},
		{sheet.Node{LastQueryStatus: "archived"}, "archived"},
		{sheet.Node{LastQueryStatus: "error"}, "error"},
		{sheet.Node{LastQueryStatus: "ok", PausedAt: 1000}, "paused"},
		{sheet.Node{LastQueryStatus: "not_found", PausedAt: 1000}, "paused"},
	}
	for _, c := range cases {
		if got := statusLabel(&c.node); got != c.want {
			t.Errorf("statusLabel(%+v) = %q, want %q", c.node, got, c.want)
		}
	}
}

func TestMetaLineStatusFirst(t *testing.T) {
	n := &sheet.Node{
		SessionID:       "S-1",
		QuietSeconds:    300,
		LastActivityAgo: 12,
		ReminderedCount: 2,
		LastQueryStatus: "not_found",
	}
	line := metaLine(n)
	if !strings.HasPrefix(line, "status=deleted ") {
		t.Errorf("metaLine should start with status, got %q", line)
	}
	if !strings.Contains(line, "quiet=5min") || !strings.Contains(line, "idle=12s") {
		t.Errorf("metaLine missing metrics: %q", line)
	}
}

func TestNodeLabelHasStatusBlock(t *testing.T) {
	n := &sheet.Node{SessionID: "S-1", SessionName: "Build website"}
	if got := nodeLabel(n); got != "■ Build website" {
		t.Errorf("nodeLabel = %q, want %q", got, "■ Build website")
	}
}
