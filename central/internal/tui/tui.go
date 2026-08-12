// Package tui implements the WOGO Central terminal UI. The TUI is a tview
// application composed of three pages (bridges, sheet, error) plus a
// fixed-height system log strip across the bottom. The app periodically
// pushes fresh state through TUI.Update; the TUI re-renders on the main loop.
package tui

import (
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/gdamore/tcell/v2"
	"github.com/rivo/tview"
	"github.com/woohahahaaa/wogo/central/internal/sheet"
)

const (
	pageBridges  = "bridges"
	pageSheet    = "sheet"
	pageError    = "error"
	noBridgeText = "<no bridge connected>"
	errLogHeight = 5
	headerHeight = 1
	statusHeight = 1
	// defaultReminderLimit is the cap used for the on-screen ratio; the real
	// cap lives in the reminder queue. Kept here to avoid a config import.
	defaultReminderLimit = 10
	// connectedWindow is the age below which a bridge is shown as "connected"
	// rather than "last seen Xs ago". Updates arrive every poll cycle, so any
	// gap larger than this is real staleness.
	connectedWindow = 2 * time.Second

	wogoVersion = "0.1.1"
)

// TUI is the top-level TUI handle. Construct with New, drive with Update,
// run with Run, stop with Stop.
type TUI struct {
	app *tview.Application

	pages      *tview.Pages
	bridgesLst *tview.List
	sheetHdr   *tview.TextView
	sheetTree  *tview.TreeView
	errorView  *tview.TextView
	errLog     *tview.TextView
	statusBar  *tview.TextView

	mu       sync.Mutex
	snapshot []*sheet.Node
	bridges  []string
	versions map[string]string
	lastSeen map[string]time.Time
	nowFn    func() time.Time // overridable for tests

	logCh   <-chan string
	logDone chan struct{}
}

// New constructs a TUI. logCh is the channel the app writes system errors to
// (the TUI displays them in the bottom strip). Pass nil to skip the watcher.
func New(logCh <-chan string) *TUI {
	t := &TUI{
		app:      tview.NewApplication(),
		lastSeen: make(map[string]time.Time),
		nowFn:    time.Now,
		logCh:    logCh,
		logDone:  make(chan struct{}),
	}
	t.build()
	return t
}

// build assembles the page primitives and the root layout. Called once from New.
func (t *TUI) build() {
	// bridgesPage: a List of bridge names.
	t.bridgesLst = tview.NewList()
	t.bridgesLst.SetBorder(true).SetTitle(" Bridges ")
	t.bridgesLst.SetSecondaryTextColor(tcell.ColorGray)
	t.bridgesLst.AddItem(noBridgeText, "", 0, nil) // initial placeholder

	// sheetPage: a header line plus a TreeView of the session tree.
	t.sheetHdr = tview.NewTextView().
		SetDynamicColors(true).
		SetTextAlign(tview.AlignLeft)
	t.sheetTree = tview.NewTreeView()
	t.sheetTree.SetBorder(true).SetTitle(" Sessions ")
	t.sheetTree.SetGraphics(true)
	t.sheetTree.SetRoot(tview.NewTreeNode("(empty)"))

	sheetFlex := tview.NewFlex().SetDirection(tview.FlexRow).
		AddItem(t.sheetHdr, headerHeight, 0, false).
		AddItem(t.sheetTree, 0, 1, true)

	// errorPage: full-screen error message.
	t.errorView = tview.NewTextView().
		SetDynamicColors(true).
		SetTextAlign(tview.AlignCenter)
	t.errorView.SetBorder(true).SetTitle(" Error ")

	// Pages container.
	t.pages = tview.NewPages()
	t.pages.AddPage(pageBridges, t.bridgesLst, true, true)
	t.pages.AddPage(pageSheet, sheetFlex, true, false)
	t.pages.AddPage(pageError, t.errorView, true, false)

	// Bottom system-log strip.
	t.errLog = tview.NewTextView().
		SetDynamicColors(true).
		SetScrollable(true).
		SetChangedFunc(func() { t.app.Draw() })
	t.errLog.SetBorder(true).SetTitle(" System ")

	t.statusBar = tview.NewTextView().
		SetDynamicColors(true).
		SetTextAlign(tview.AlignLeft)
	t.statusBar.SetText(statusBarText(nil))

	root := tview.NewFlex().SetDirection(tview.FlexRow).
		AddItem(t.pages, 0, 1, true).
		AddItem(t.errLog, errLogHeight, 0, false).
		AddItem(t.statusBar, statusHeight, 0, false)

	t.app.SetRoot(root, true).SetInputCapture(t.handleKey)
}

// Run starts the tview event loop; blocks until Stop is called or the user quits.
func (t *TUI) Run() error {
	if t.logCh != nil {
		go t.watchLog()
	}
	return t.app.Run()
}

// Stop tears down the tview loop. Safe to call from any goroutine.
func (t *TUI) Stop() {
	t.app.Stop()
}

// ShowError switches to the error page and displays message.
// Used for blocking errors (e.g. a second bridge registering).
func (t *TUI) ShowError(message string) {
	t.app.QueueUpdateDraw(func() {
		t.errorView.SetText(message)
		t.pages.SwitchToPage(pageError)
	})
}

// Update replaces the cached state and refreshes both pages.
// Safe to call from any goroutine.
func (t *TUI) Update(snapshot []*sheet.Node, bridges []string, versions map[string]string) {
	t.app.QueueUpdateDraw(func() {
		t.mu.Lock()
		defer t.mu.Unlock()
		t.snapshot = snapshot
		t.bridges = bridges
		t.versions = versions
		now := t.nowFn()
		for _, b := range bridges {
			t.lastSeen[b] = now
		}
		t.refreshBridges()
		t.refreshSheet()
	})
}

func (t *TUI) refreshBridges() {
	t.bridgesLst.Clear()
	if len(t.bridges) == 0 {
		t.bridgesLst.AddItem(noBridgeText, "", 0, nil)
		t.statusBar.SetText(statusBarText(nil))
		return
	}
	now := t.nowFn()
	for _, name := range t.bridges {
		last, ok := t.lastSeen[name]
		var text string
		switch {
		case !ok:
			text = fmt.Sprintf("%s (connected)", name)
		case now.Sub(last) <= connectedWindow:
			text = fmt.Sprintf("%s (connected)", name)
		default:
			ago := int(now.Sub(last).Seconds())
			text = fmt.Sprintf("%s (last seen %ds ago)", name, ago)
		}
		t.bridgesLst.AddItem(text, "", 0, func() {
			t.pages.SwitchToPage(pageSheet)
			t.app.SetFocus(t.sheetTree)
		})
	}
	t.statusBar.SetText(statusBarText(t.versions))
}

func (t *TUI) refreshSheet() {
	root := tview.NewTreeNode("").SetColor(tcell.ColorDefault)
	if len(t.snapshot) == 0 {
		root.AddChild(tview.NewTreeNode("(no sessions yet)"))
	} else {
		for _, n := range t.snapshot {
			root.AddChild(t.buildTreeNode(n))
		}
	}
	t.sheetTree.SetRoot(root).SetCurrentNode(root)
	t.sheetHdr.SetText(fmt.Sprintf(" Bridges: %d | Sessions: %d ",
		len(t.bridges), countNodes(t.snapshot)))
}

// buildTreeNode converts a sheet node (and its subtree) to a tview tree node.
func (t *TUI) buildTreeNode(n *sheet.Node) *tview.TreeNode {
	tn := tview.NewTreeNode(formatNodeText(n)).
		SetColor(nodeColor(n)).
		SetExpanded(true)
	for _, c := range n.Children {
		tn.AddChild(t.buildTreeNode(c))
	}
	return tn
}

// handleKey is the global input capture. Quit on q / Ctrl-C; back on b / Esc.
func (t *TUI) handleKey(event *tcell.EventKey) *tcell.EventKey {
	if event.Key() == tcell.KeyCtrlC {
		t.app.Stop()
		return nil
	}
	if event.Key() == tcell.KeyEscape {
		if name, _ := t.pages.GetFrontPage(); name != pageBridges {
			t.pages.SwitchToPage(pageBridges)
			t.app.SetFocus(t.bridgesLst)
			return nil
		}
	}
	switch event.Rune() {
	case 'q', 'Q':
		t.app.Stop()
		return nil
	case 'b', 'B':
		if name, _ := t.pages.GetFrontPage(); name != pageBridges {
			t.pages.SwitchToPage(pageBridges)
			t.app.SetFocus(t.bridgesLst)
			return nil
		}
	}
	return event
}

// watchLog drains the error channel and appends each line to the bottom strip.
// Exits when logCh is closed.
func (t *TUI) watchLog() {
	defer close(t.logDone)
	for msg := range t.logCh {
		t.app.QueueUpdateDraw(func() {
			fmt.Fprintf(t.errLog, "[%s] %s\n",
				t.nowFn().Format("15:04:05"), msg)
		})
	}
}

// formatNodeText renders one node's display line.
func formatNodeText(n *sheet.Node) string {
	name := n.SessionName
	if name == "" {
		name = n.SessionID
	}
	return fmt.Sprintf("%s | quiet=%s | idle=%s | reminded=%d/%d | status=%s",
		name,
		formatDuration(n.QuietSeconds),
		formatDuration(n.LastActivityAgo),
		n.ReminderedCount, defaultReminderLimit,
		n.LastQueryStatus)
}

// nodeColor returns red when a leaf is over its quiet threshold, white otherwise.
func nodeColor(n *sheet.Node) tcell.Color {
	if needsAttention(n) {
		return tcell.ColorRed
	}
	return tcell.ColorWhite
}

// needsAttention is the red-flag predicate from the design spec.
func needsAttention(n *sheet.Node) bool {
	return n.LastActivityAgo >= n.QuietSeconds &&
		n.ReminderedCount < defaultReminderLimit &&
		len(n.Children) == 0
}

// formatDuration renders seconds as "5min" / "5min30s" / "42s".
func formatDuration(sec int) string {
	if sec >= 60 {
		m := sec / 60
		s := sec % 60
		if s == 0 {
			return fmt.Sprintf("%dmin", m)
		}
		return fmt.Sprintf("%dmin%ds", m, s)
	}
	return fmt.Sprintf("%ds", sec)
}

// countNodes returns the number of nodes in a forest of trees.
func countNodes(roots []*sheet.Node) int {
	n := 0
	var walk func(*sheet.Node)
	walk = func(node *sheet.Node) {
		if node == nil {
			return
		}
		n++
		for _, c := range node.Children {
			walk(c)
		}
	}
	for _, r := range roots {
		walk(r)
	}
	return n
}

func joinBridgeNames(names []string) string {
	return strings.Join(names, ", ")
}

func statusBarText(versions map[string]string) string {
	if len(versions) == 0 {
		return fmt.Sprintf(" WOGO Central v%s | Bridge: <none> ", wogoVersion)
	}
	parts := make([]string, 0, len(versions))
	for agent, ver := range versions {
		if ver == "" {
			ver = "?"
		}
		parts = append(parts, fmt.Sprintf("%s bridge v%s", agent, ver))
	}
	sort.Strings(parts)
	return fmt.Sprintf(" WOGO Central v%s | %s ", wogoVersion, strings.Join(parts, ", "))
}
