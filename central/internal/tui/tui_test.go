package tui

import (
	"strings"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/sheet"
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
	for _, want := range []string{"Build website", "5min", "12s", "2/10", "ok"} {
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
	if tui.lastSeen == nil {
		t.Fatal("lastSeen map not initialised")
	}
}

// TestLastSeenBump is a small but representative test of the bridges state
// transition: an empty list, then one bridge, then the same bridge still
// "connected", then no bridge again, etc. We avoid QueueUpdateDraw (which
// deadlocks without a running app) and exercise the underlying state directly.
func TestLastSeenBump(t *testing.T) {
	tui := New(nil)
	now := time.Unix(1_000_000, 0)
	tui.nowFn = func() time.Time { return now }

	// refreshBridges does not take t.mu itself; the caller must hold it.
	tui.refreshBridges()
	if got := tui.bridgesLst.GetItemCount(); got != 1 {
		t.Errorf("empty bridges should render 1 placeholder, got %d", got)
	}
	if main, _ := tui.bridgesLst.GetItemText(0); main != noBridgeText {
		t.Errorf("placeholder text = %q, want %q", main, noBridgeText)
	}

	now = now.Add(3 * time.Second)
	tui.bridges = []string{"opencode"}
	tui.lastSeen["opencode"] = now
	tui.refreshBridges()
	if got := tui.bridgesLst.GetItemCount(); got != 1 {
		t.Errorf("one bridge should render 1 item, got %d", got)
	}
	if main, _ := tui.bridgesLst.GetItemText(0); !strings.Contains(main, "connected") {
		t.Errorf("fresh bridge should say connected, got %q", main)
	}

	now = now.Add(10 * time.Second)
	tui.refreshBridges()
	if main, _ := tui.bridgesLst.GetItemText(0); !strings.Contains(main, "opencode") {
		t.Errorf("stale bridge row should still show the name, got %q", main)
	}
}
