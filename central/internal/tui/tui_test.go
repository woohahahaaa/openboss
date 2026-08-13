package tui

import (
	"strings"
	"testing"
	"time"

	"github.com/gdamore/tcell/v2"
	"github.com/rivo/tview"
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
	for _, want := range []string{"Build website", "5min", "12s", "reminding 2/10"} {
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
	if tui.sidebarLst == nil {
		t.Fatal("sidebar List not constructed")
	}
	if tui.sheetTree == nil {
		t.Fatal("sheet TreeView not constructed")
	}
	if tui.errLog == nil {
		t.Fatal("errLog TextView not constructed")
	}
}

// TestProcessPickerState exercises the sidebar rendering: empty list, then
// one process, then selection state reflected in the sheet page title.
// We avoid QueueUpdateDraw (which deadlocks without a running app) and
// exercise the underlying state directly.
func TestProcessPickerState(t *testing.T) {
	tui := New(nil)
	tui.nowFn = func() time.Time { return time.Unix(1_000_000, 0) }

	tui.refreshSidebar()
	// The sidebar list holds only agents; the version line and the settings
	// entry are pinned in the fixed bottom of the sidebar column.
	if got := tui.sidebarLst.GetItemCount(); got != 1 {
		t.Errorf("empty processes should render 1 item (placeholder), got %d", got)
	}
	if main, _ := tui.sidebarLst.GetItemText(0); main != noBridgeText {
		t.Errorf("placeholder text = %q, want %q", main, noBridgeText)
	}
	if got := tui.sidebarSettingsBtn.GetLabel(); got != "⚙ 系统设置" {
		t.Errorf("settings button label = %q, want %q", got, "⚙ 系统设置")
	}
	if got := tui.sidebarVerText.GetText(true); !strings.Contains(got, "WOGO Central v") {
		t.Errorf("sidebar version text = %q, want it to contain %q", got, "WOGO Central v")
	}

	tui.processes = []wsserver.ProcessSummary{
		{Agent: "opencode", ParentPID: 99999},
		{Agent: "opencode", ParentPID: 12345},
	}
	tui.selectedProcessPID = 12345
	tui.refreshSidebar()
	// Both processes belong to the same agent, so they dedupe to one row.
	if got := tui.sidebarLst.GetItemCount(); got != 1 {
		t.Errorf("two same-agent processes should render 1 item, got %d", got)
	}
	main, _ := tui.sidebarLst.GetItemText(0)
	if !strings.HasPrefix(main, "> ") {
		t.Errorf("selected agent row should carry the '> ' marker, got %q", main)
	}

	tui.refreshSheet()
	if got := tui.sheetTree.GetTitle(); got != "Openclaw (PID: 12345) Sessions" {
		t.Errorf("sheet title = %q, want %q", got, "Openclaw (PID: 12345) Sessions")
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
	tui.refreshSidebar()

	// All three processes share one agent, so the list has a single row.
	tui.sidebarLst.SetCurrentItem(0)
	if got := tui.sidebarLst.GetCurrentItem(); got != 0 {
		t.Fatalf("precondition: current item = %d, want 0", got)
	}

	tui.refreshSidebar()
	if got := tui.sidebarLst.GetCurrentItem(); got != 0 {
		t.Errorf("selection after refresh = %d, want 0 (not reset)", got)
	}

	// Shrink the list so the saved index is out of range: it must clamp to the
	// last row instead of panicking or resetting.
	tui.processes = []wsserver.ProcessSummary{
		{Agent: "opencode", ParentPID: 99999},
		{Agent: "claude", ParentPID: 22222},
		{Agent: "gemini", ParentPID: 33333},
	}
	tui.refreshSidebar()
	tui.sidebarLst.SetCurrentItem(2) // gemini row
	tui.processes = []wsserver.ProcessSummary{
		{Agent: "opencode", ParentPID: 99999},
	}
	tui.refreshSidebar()
	if got := tui.sidebarLst.GetCurrentItem(); got != 0 {
		t.Errorf("selection after shrink = %d, want 0 (clamped to last row)", got)
	}
}

// TestDisplayAgentName pins the first-letter capitalization of agent names.
func TestDisplayAgentName(t *testing.T) {
	cases := []struct {
		in, want string
	}{
		{"opencode", "Openclaw"},
		{"claude", "Claude"},
		{"gemini", "Gemini"},
		{"", ""},
	}
	for _, c := range cases {
		if got := displayAgentName(c.in); got != c.want {
			t.Errorf("displayAgentName(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

// TestStatusBarButtons pins the focusable status-bar rendering: labels
// reflect the selected process and the bridge version.
func TestStatusBarButtons(t *testing.T) {
	tui := New(nil)

	// No process, no versions.
	tui.refreshSidebar()
	if got := tui.statusProcBtn.GetLabel(); got != "Openclaw (no process)" {
		t.Errorf("proc label = %q, want %q", got, "Openclaw (no process)")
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
	tui.refreshSidebar()
	if got := tui.statusProcBtn.GetLabel(); got != "Openclaw (PID: 12345) (+1)" {
		t.Errorf("proc label = %q, want %q", got, "Openclaw (PID: 12345) (+1)")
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
	tui.focusStatusBtn(4) // wraps to index 0
	if got := tui.statusBtnIndex(); got != 0 {
		t.Errorf("statusBtnIndex() after focusStatusBtn(4) = %d, want 0", got)
	}
}

// TestRefreshSheetPreservesSelection pins the fix for the session tree
// jumping back to the first row on every poll: the selected session must be
// reselected after the tree is rebuilt.
func TestRefreshSheetPreservesSelection(t *testing.T) {
	tui := New(nil)
	tui.snapshot = []*sheet.Node{
		{
			SessionID:   "S1",
			SessionName: "first",
			Children: []*sheet.Node{
				{SessionID: "S1-1", SessionName: "child"},
			},
		},
		{SessionID: "S2", SessionName: "second"},
	}
	tui.refreshSheet()

	// Select a deep child, then rebuild the tree from identical data.
	child := findNodeByRef(tui.sheetTree.GetRoot(), "S1-1")
	if child == nil {
		t.Fatalf("setup: child S1-1 not found in tree")
	}
	tui.sheetTree.SetCurrentNode(child)
	tui.refreshSheet()

	got := tui.sheetTree.GetCurrentNode().GetReference()
	if got != "S1-1" {
		t.Errorf("selection after refresh = %v, want %q (not reset to root)", got, "S1-1")
	}

	// A vanished session falls back to the root instead of panicking.
	tui.snapshot = []*sheet.Node{{SessionID: "S2", SessionName: "second"}}
	tui.refreshSheet()
	if cur := tui.sheetTree.GetCurrentNode(); cur != tui.sheetTree.GetRoot() {
		t.Errorf("selection after session vanishes = %v, want root", cur)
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
		LastQueryStatus: "not_found",
	}
	line := metaLine(n)
	if !strings.HasPrefix(line, "deleted ") {
		t.Errorf("metaLine should start with status, got %q", line)
	}
	if !strings.Contains(line, "0s/5min") {
		t.Errorf("metaLine missing metrics: %q", line)
	}
	if strings.Contains(line, "/10") {
		t.Errorf("metaLine with zero reminded count should not show a fraction, got %q", line)
	}
}

func TestMetaLineIncludesModel(t *testing.T) {
	n := &sheet.Node{
		SessionID:       "S-1",
		QuietSeconds:    300,
		LastActivityAgo: 12,
		ReminderedCount: 2,
		LastQueryStatus: "ok",
		Model:           "wooh-openai-c/deepseek-v4-flash",
	}
	line := metaLine(n)
	if !strings.HasSuffix(line, "| wooh-openai-c/deepseek-v4-flash") {
		t.Errorf("metaLine should end with the model, got %q", line)
	}
	if strings.Contains(line, "model=") {
		t.Errorf("metaLine should not carry a model= prefix, got %q", line)
	}
	if got := metaLine(&sheet.Node{SessionID: "S-2"}); strings.Contains(got, "model=") {
		t.Errorf("metaLine with empty model should omit it, got %q", got)
	}
}

// TestMetaLineReminding confirms a session that already has reminders fired
// shows the reminding status with the count/cap fraction.
func TestMetaLineReminding(t *testing.T) {
	n := &sheet.Node{
		SessionID:       "S-1",
		QuietSeconds:    300,
		LastActivityAgo: 12,
		ReminderedCount: 3,
		LastQueryStatus: "ok",
	}
	if got := metaLine(n); !strings.HasPrefix(got, "reminding 3/10 ") {
		t.Errorf("metaLine should show reminding with fraction, got %q", got)
	}
}

// TestMetaLinePausedBeatsReminding confirms paused wins even when the session
// has already been reminded.
func TestMetaLinePausedBeatsReminding(t *testing.T) {
	n := &sheet.Node{
		SessionID:       "S-1",
		QuietSeconds:    300,
		LastActivityAgo: 12,
		ReminderedCount: 3,
		PausedAt:        1000,
		LastQueryStatus: "ok",
	}
	got := metaLine(n)
	if !strings.HasPrefix(got, "paused ") {
		t.Errorf("metaLine should show paused over reminding, got %q", got)
	}
	if strings.Contains(got, "/10") {
		t.Errorf("paused metaLine should not show a fraction, got %q", got)
	}
}

// TestMetaLineIdleFreezesUnlessRunningOrReminding pins the rule that idle time
// only accrues for live (running) or reminded sessions; every other status
// (paused, deleted, archived, error) freezes idle at 0s.
func TestMetaLineIdleFreezesUnlessRunningOrReminding(t *testing.T) {
	base := func(status string) *sheet.Node {
		return &sheet.Node{
			SessionID:       "S-1",
			QuietSeconds:    300,
			LastActivityAgo: 42,
			ReminderedCount: 0,
			LastQueryStatus: status,
		}
	}

	// Running → idle keeps ticking.
	if got := metaLine(base("ok")); !strings.Contains(got, "42s/5min") {
		t.Errorf("running should show live idle, got %q", got)
	}
	// Reminding → idle keeps ticking.
	n := base("ok")
	n.ReminderedCount = 2
	if got := metaLine(n); !strings.Contains(got, "42s/5min") {
		t.Errorf("reminding should show live idle, got %q", got)
	}
	// Non-live statuses → idle frozen at 0s.
	for _, status := range []string{"not_found", "archived", "error"} {
		if got := metaLine(base(status)); !strings.Contains(got, "0s/5min") {
			t.Errorf("%s should freeze idle at 0s, got %q", status, got)
		}
	}
}

func TestNodeLabelHasStatusBlock(t *testing.T) {
	n := &sheet.Node{SessionID: "S-1", SessionName: "Build website"}
	if got := nodeLabel(n); got != "■ Build website" {
		t.Errorf("nodeLabel = %q, want %q", got, "■ Build website")
	}
}

// TestTreeKey pins the structural fingerprint used for incremental refresh:
// identical structure (even with different numeric metrics) yields the same
// key, while adding/removing or reparenting a node changes it.
func TestTreeKey(t *testing.T) {
	base := []*sheet.Node{
		{
			SessionID:   "S1",
			SessionName: "first",
			Children: []*sheet.Node{
				{SessionID: "S1-1", SessionName: "child"},
			},
		},
		{SessionID: "S2", SessionName: "second"},
	}

	// Numeric metric changes must NOT change the key.
	metricsChanged := []*sheet.Node{
		{
			SessionID:       "S1",
			SessionName:     "renamed", // name is not part of the key either
			LastActivityAgo: 999,
			Children: []*sheet.Node{
				{SessionID: "S1-1", ReminderedCount: 5, QuietSeconds: 1},
			},
		},
		{SessionID: "S2", LastActivityAgo: 42},
	}
	if got, want := treeKey(metricsChanged), treeKey(base); got != want {
		t.Errorf("metric-only change changed key: got %q, want %q", got, want)
	}

	// Adding a session must change the key.
	added := append(append([]*sheet.Node{}, base...), &sheet.Node{SessionID: "S3"})
	if got, want := treeKey(added), treeKey(base); got == want {
		t.Errorf("added session did not change key: %q", got)
	}

	// Removing a child must change the key.
	removed := []*sheet.Node{
		{SessionID: "S1", Children: nil},
		{SessionID: "S2"},
	}
	if got, want := treeKey(removed), treeKey(base); got == want {
		t.Errorf("removed child did not change key: %q", got)
	}

	// Reparenting a node (same ids, different parent) must change the key.
	reparented := []*sheet.Node{
		{SessionID: "S1"},
		{SessionID: "S2", Children: []*sheet.Node{{SessionID: "S1-1"}}},
	}
	if got, want := treeKey(reparented), treeKey(base); got == want {
		t.Errorf("reparenting did not change key: %q", got)
	}
}

// TestIncrementalRefreshPinsSelection confirms that a metric-only poll does not
// rebuild the tree (root pointer stays identical), so the user's selection and
// expansion survive; a structural change does rebuild.
func TestIncrementalRefreshPinsSelection(t *testing.T) {
	tui := New(nil)
	tui.snapshot = []*sheet.Node{
		{
			SessionID:   "S1",
			SessionName: "first",
			Children: []*sheet.Node{
				{SessionID: "S1-1", SessionName: "child"},
			},
		},
		{SessionID: "S2", SessionName: "second"},
	}
	tui.refreshSheet()
	root1 := tui.sheetTree.GetRoot()

	// Select a deep child; a metric-only refresh must not rebuild the tree.
	child := findNodeByRef(root1, "S1-1")
	if child == nil {
		t.Fatalf("setup: child S1-1 not found")
	}
	tui.sheetTree.SetCurrentNode(child)

	tui.snapshot[0].Children[0].LastActivityAgo = 42
	tui.refreshSheet()

	if got := tui.sheetTree.GetRoot(); got != root1 {
		t.Errorf("metric-only refresh rebuilt the tree root (pointer changed)")
	}
	if got := tui.sheetTree.GetCurrentNode().GetReference(); got != "S1-1" {
		t.Errorf("selection after metric-only refresh = %v, want %q", got, "S1-1")
	}
	// The info line should reflect the new metric without a rebuild.
	if got := findNodeByRef(root1, "S1-1").GetChildren()[0].GetText(); !strings.Contains(got, "42s/0s") {
		t.Errorf("info line not updated in place: %q", got)
	}

	// A structural change (added session) must rebuild the tree.
	tui.snapshot = append(tui.snapshot, &sheet.Node{SessionID: "S3", SessionName: "third"})
	tui.refreshSheet()
	if got := tui.sheetTree.GetRoot(); got == root1 {
		t.Errorf("structural change did not rebuild the tree root")
	}
	if findNodeByRef(tui.sheetTree.GetRoot(), "S3") == nil {
		t.Errorf("added session S3 missing after rebuild")
	}
}

// TestTreeSelectedStyle pins the tree focus highlight: a session node keeps
// its status color in the foreground with the dimmed background plus bold,
// while info lines fall back to the generic focus style (which is now the
// default style because focus is signaled by the outer border only).
func TestTreeSelectedStyle(t *testing.T) {
	n := tview.NewTreeNode("■ foo").SetColor(tcell.ColorRed)
	n.SetSelectedTextStyle(treeSelectedStyle(n))
	fg, bg, attrs := n.GetSelectedTextStyle().Decompose()
	if fg != tcell.ColorRed {
		t.Errorf("selected foreground = %v, want status color red", fg)
	}
	if bg != focusBgColor {
		t.Errorf("selected background = %v, want %v (dimmed)", bg, focusBgColor)
	}
	if attrs&tcell.AttrBold == 0 {
		t.Errorf("selected style missing bold")
	}

	info := tview.NewTreeNode("running | 5min/12s")
	info.SetSelectedTextStyle(treeSelectedStyle(info))
	fg2, _, attrs2 := info.GetSelectedTextStyle().Decompose()
	if fg2 != tcell.ColorDefault || attrs2&tcell.AttrBold != 0 {
		t.Errorf("info selected style = fg %v, attrs %v; want default with no bold", fg2, attrs2)
	}
}

// TestApplyTreeFocusStyle confirms the tree highlight is cleared on blur so a
// sibling widget does not stay highlighted when focus moves away.
func TestApplyTreeFocusStyle(t *testing.T) {
	tui := New(nil)
	tui.snapshot = []*sheet.Node{{SessionID: "S1", SessionName: "first"}}
	tui.refreshSheet()
	// Walk to the first session node (text starts with "■ "), not its info
	// child which has no marker and falls back to the focus style.
	var sessionNode *tview.TreeNode
	tui.sheetTree.GetRoot().Walk(func(node, parent *tview.TreeNode) bool {
		if sessionNode == nil && strings.HasPrefix(node.GetText(), "■ ") {
			sessionNode = node
			return false
		}
		return true
	})
	if sessionNode == nil {
		t.Fatal("no session node found")
	}
	tui.sheetTree.SetCurrentNode(sessionNode)

	tui.applyTreeFocusStyle(true)
	_, bg, attrs := sessionNode.GetSelectedTextStyle().Decompose()
	if bg != focusBgColor || attrs&tcell.AttrBold == 0 {
		t.Errorf("focused style = bg %v, attrs %v; want dimmed bold", bg, attrs)
	}

	tui.applyTreeFocusStyle(false)
	if got := sessionNode.GetSelectedTextStyle(); got != sessionNode.GetTextStyle() {
		t.Errorf("blur did not restore normal style: got %v, want %v", got, sessionNode.GetTextStyle())
	}
}

// TestFocusStyleIsDefault confirms the shared focusStyle no longer paints
// background or foreground. Focus is signalled solely by the outer border.
func TestFocusStyleIsDefault(t *testing.T) {
	fg, bg, attrs := focusStyle.Decompose()
	if fg != tcell.ColorDefault || bg != tcell.ColorDefault || attrs != 0 {
		t.Errorf("focusStyle = fg %v bg %v attrs %v; want fully default", fg, bg, attrs)
	}
}

// TestButtonFocusStyle pins the focus highlight used on every button: light
// gray background, black text, bold and underlined. Everything else (lists,
// form fields, the sheet tree) uses a different mechanism and stays
// unaffected.
func TestButtonFocusStyle(t *testing.T) {
	fg, bg, attrs := buttonFocusStyle.Decompose()
	if bg != tcell.ColorLightGray {
		t.Errorf("buttonFocusStyle background = %v, want LightGray", bg)
	}
	if fg != tcell.ColorBlack {
		t.Errorf("buttonFocusStyle foreground = %v, want Black", fg)
	}
	if attrs&tcell.AttrBold == 0 {
		t.Errorf("buttonFocusStyle missing bold")
	}
	if attrs&tcell.AttrUnderline == 0 {
		t.Errorf("buttonFocusStyle missing underline")
	}
}

// TestSettingsSidebarMode covers the sidebar mode switch: entering settings
// mode turns the sidebar into the settings menu (返回 + four panels), the
// selected menu entry switches the right-hand content page, and leaving
// restores the connected-agents list.
func TestSettingsSidebarMode(t *testing.T) {
	tui := New(nil)
	if got := tui.sidebarMode; got != modeAgents {
		t.Fatalf("initial sidebarMode = %q, want %q", got, modeAgents)
	}

	tui.enterSettingsMode()
	if got := tui.sidebarMode; got != modeSettings {
		t.Fatalf("sidebarMode after enter = %q, want %q", got, modeSettings)
	}
	if got := tui.sidebarLst.GetTitle(); got != " 设置 " {
		t.Errorf("settings-mode title = %q, want %q", got, " 设置 ")
	}
	if got := tui.sidebarLst.GetItemCount(); got != 5 {
		t.Errorf("settings menu item count = %d, want 5", got)
	}
	if main, _ := tui.sidebarLst.GetItemText(0); !strings.Contains(main, "返回") {
		t.Errorf("first menu entry = %q, want it to contain 返回", main)
	}
	if main, _ := tui.sidebarLst.GetItemText(1); main != "运行状态" {
		t.Errorf("second menu entry = %q, want 运行状态", main)
	}

	// Selecting a menu entry switches the right-hand content page.
	tui.selectSettingsPanel(settingsPanelConfig)
	if name, _ := tui.settingsContent.GetFrontPage(); name != settingsPanelConfig {
		t.Errorf("content front page = %q, want %q", name, settingsPanelConfig)
	}

	// 返回 restores the agents list (placeholder row when no processes).
	tui.leaveSettingsMode()
	if got := tui.sidebarMode; got != modeAgents {
		t.Errorf("sidebarMode after leave = %q, want %q", got, modeAgents)
	}
	if got := tui.sidebarLst.GetItemCount(); got != 1 {
		t.Errorf("agents-mode item count = %d, want 1 (placeholder)", got)
	}
}

// TestOverlayModals checks the picker and info overlays are registered as
// full-screen pages on the root pages container.
func TestOverlayModals(t *testing.T) {
	tui := New(nil)
	if !tui.modalPages.HasPage(pagePicker) {
		t.Errorf("modalPages missing %q page", pagePicker)
	}
	if !tui.modalPages.HasPage(pageInfo) {
		t.Errorf("modalPages missing %q page", pageInfo)
	}
}
