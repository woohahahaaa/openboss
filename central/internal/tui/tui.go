// Package tui implements the WOGO Central terminal UI. The TUI is a tview
// application with a left navigation sidebar (connected agents, settings) and
// a right content column (pages on top, system log and status bar below).
// The app periodically pushes fresh state through TUI.Update; the TUI
// re-renders on the main loop.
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
	"github.com/woohahahaaa/wogo/central/internal/wsserver"
)

const (
	pageSheet    = "sheet"
	pageError    = "error"
	pageSettings = "settings"
	pagePicker   = "picker"
	pageInfo     = "info"
	noBridgeText = "<no bridge connected>"
	sidebarWidth = 24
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

	wogoVersion = "0.1.2"
)

// bridgeColors is a fixed palette assigned by bridge index in the active list.
var bridgeColors = []tcell.Color{
	tcell.ColorRed,
	tcell.ColorGreen,
	tcell.ColorBlue,
	tcell.ColorYellow,
	tcell.ColorDarkCyan,
	tcell.ColorDarkMagenta,
}

// colorNames maps tcell.Color values back to their string names for tview tags.
var colorNames = func() map[tcell.Color]string {
	m := make(map[tcell.Color]string, len(tcell.ColorNames))
	for name, c := range tcell.ColorNames {
		m[c] = name
	}
	return m
}()

// colorForBridge returns the palette color for the bridge at the given index.
func colorForBridge(idx int) tcell.Color {
	if idx < 0 || idx >= len(bridgeColors) {
		return tcell.ColorWhite
	}
	return bridgeColors[idx]
}

// colorName returns the string name of a tcell.Color for use in tview dynamic color tags.
func colorName(c tcell.Color) string {
	if n, ok := colorNames[c]; ok {
		return n
	}
	return "white"
}

// TUI is the top-level TUI handle. Construct with New, drive with Update,
// run with Run, stop with Stop.
type TUI struct {
	app *tview.Application

	pages      *tview.Pages
	sidebarLst *tview.List
	sheetHdr   *tview.Button
	sheetTree  *tview.TreeView
	errorView  *tview.TextView
	errLog     *tview.TextView

	// Pinned bottom of the sidebar: version line and the settings entry.
	sidebarVerText     *tview.TextView
	sidebarSettingsBtn *tview.Button

	// Focusable bottom status bar: one Button per status item.
	statusBar       *tview.Flex
	statusProcBtn   *tview.Button
	statusBridgeBtn *tview.Button

	// Overlays hosted on the root pages: process picker and version info.
	modalPages *tview.Pages
	pickerFlex *tview.Flex
	pickerList *tview.List
	infoModal  *tview.Modal
	// status-bar button index to refocus when the info modal closes.
	infoReturnBtn int

	mu       sync.Mutex
	snapshot []*sheet.Node
	// processes holds the distinct OpenCode processes (parent PIDs) for the
	// picker and the top header.
	processes          []wsserver.ProcessSummary
	selectedProcessPID int
	versions           map[string]string
	nowFn              func() time.Time // overridable for tests

	onBridgeSelect func(pid int)

	logCh   <-chan string
	logDone chan struct{}
}

// New constructs a TUI. logCh is the channel the app writes system errors to
// (the TUI displays them in the bottom strip). Pass nil to skip the watcher.
func New(logCh <-chan string) *TUI {
	t := &TUI{
		app:     tview.NewApplication(),
		nowFn:   time.Now,
		logCh:   logCh,
		logDone: make(chan struct{}),
	}
	t.build()
	return t
}

// SetOnBridgeSelect registers a callback invoked when the user selects an
// OpenCode process from the picker modal. The callback receives the selected
// parent process PID.
func (t *TUI) SetOnBridgeSelect(fn func(int)) {
	t.onBridgeSelect = fn
}

// build assembles the page primitives and the root layout. Called once from New.
func (t *TUI) build() {
	// sidebar: connected agents list; version and settings are pinned below.
	t.sidebarLst = tview.NewList()
	t.sidebarLst.SetBorder(true).SetTitle(" 已连接 Agent ")
	t.sidebarLst.SetSecondaryTextColor(tcell.ColorGray)

	t.sidebarVerText = tview.NewTextView().
		SetDynamicColors(true).
		SetTextAlign(tview.AlignCenter).
		SetText(" WOGO Central v" + wogoVersion)
	t.sidebarSettingsBtn = tview.NewButton("⚙ 系统设置")
	t.sidebarSettingsBtn.SetSelectedFunc(func() {
		t.pages.SwitchToPage(pageSettings)
	})
	t.sidebarSettingsBtn.SetExitFunc(func(key tcell.Key) {
		switch key {
		case tcell.KeyTab:
			t.focusNextTab()
		case tcell.KeyBacktab:
			t.focusPrevTab()
		}
	})
	sidebarBottom := tview.NewFlex().SetDirection(tview.FlexRow).
		AddItem(t.sidebarVerText, 1, 0, false).
		AddItem(t.sidebarSettingsBtn, 1, 0, false)

	// sheetPage: a focusable header button (current OpenCode process; press
	// Enter to open the picker) plus a TreeView of the session tree.
	t.sheetHdr = tview.NewButton("").SetSelectedFunc(func() {
		t.showProcessPicker()
	})
	t.sheetHdr.SetBorder(true)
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
	t.pages.AddPage(pageSheet, sheetFlex, true, true)
	t.pages.AddPage(pageError, t.errorView, true, false)
	t.pages.AddPage(pageSettings, buildSettingsPage(t), true, false)

	// Focusable bottom status bar: one Button per status item. Tab/arrows move
	// focus between them; Enter triggers each item's action.
	t.statusProcBtn = tview.NewButton("opencode (no process)")
	t.statusProcBtn.SetSelectedFunc(func() { t.showProcessPicker() })
	t.statusProcBtn.SetExitFunc(func(key tcell.Key) {
		switch key {
		case tcell.KeyTab:
			t.focusStatusBtn(1)
		case tcell.KeyBacktab:
			t.focusStatusBtn(1)
		}
	})

	t.statusBridgeBtn = tview.NewButton("bridge v?")
	t.statusBridgeBtn.SetSelectedFunc(func() {
		t.infoReturnBtn = 1
		t.showInfoModal(fmt.Sprintf("OpenCode bridge v%s\n版本信息占位，后续扩展", t.bridgeVersion()))
	})
	t.statusBridgeBtn.SetExitFunc(func(key tcell.Key) {
		switch key {
		case tcell.KeyTab:
			t.focusStatusBtn(0)
		case tcell.KeyBacktab:
			t.focusStatusBtn(0)
		}
	})

	t.statusBar = tview.NewFlex().
		AddItem(t.statusProcBtn, 0, 1, false).
		AddItem(t.statusBridgeBtn, 0, 1, false)
	t.updateStatusBar()

	// Bridge picker modal — a centered Flex containing a List.
	t.pickerList = tview.NewList()
	t.pickerList.SetBorder(true).SetTitle(" Select Bridge ")
	t.pickerList.SetSecondaryTextColor(tcell.ColorGray)
	t.pickerList.SetDoneFunc(func() {
		t.closePicker()
	})

	t.pickerFlex = tview.NewFlex().
		AddItem(nil, 0, 1, false).
		AddItem(tview.NewFlex().SetDirection(tview.FlexRow).
			AddItem(nil, 0, 1, false).
			AddItem(t.pickerList, 0, 1, true).
			AddItem(nil, 0, 1, false),
			60, 0, true).
		AddItem(nil, 0, 1, false)

	// Version-info placeholder modal.
	t.infoModal = tview.NewModal().
		AddButtons([]string{"OK"}).
		SetDoneFunc(func(_ int, _ string) {
			t.closeInfoModal()
		})

	// Bottom system-log strip.
	t.errLog = tview.NewTextView().
		SetDynamicColors(true).
		SetScrollable(true).
		SetChangedFunc(func() { t.app.Draw() })
	t.errLog.SetBorder(true).SetTitle(" System ")

	// Left sidebar column (fixed width): agent list on top, pinned version and
	// settings rows below; pages, error log and status bar stacked on the right.
	sidebarFlex := tview.NewFlex().SetDirection(tview.FlexRow).
		AddItem(t.sidebarLst, 0, 1, true).
		AddItem(sidebarBottom, 2, 0, false)
	rightCol := tview.NewFlex().SetDirection(tview.FlexRow).
		AddItem(t.pages, 0, 1, true).
		AddItem(t.errLog, errLogHeight, 0, false).
		AddItem(t.statusBar, statusHeight, 0, false)
	root := tview.NewFlex().SetDirection(tview.FlexColumn).
		AddItem(sidebarFlex, sidebarWidth, 0, true).
		AddItem(rightCol, 0, 1, false)

	// Wrap root in a Pages so we can overlay the picker and the info modal.
	t.modalPages = tview.NewPages()
	t.modalPages.AddPage("root", root, true, true)
	t.modalPages.AddPage(pagePicker, t.pickerFlex, true, false)
	t.modalPages.AddPage(pageInfo, t.infoModal, true, false)

	t.app.SetRoot(t.modalPages, true).SetInputCapture(t.handleKey)
	t.refreshSidebar()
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
func (t *TUI) Update(snapshot []*sheet.Node, processes []wsserver.ProcessSummary, selectedPID int, versions map[string]string) {
	t.app.QueueUpdateDraw(func() {
		t.mu.Lock()
		defer t.mu.Unlock()
		t.snapshot = snapshot
		t.processes = processes
		t.selectedProcessPID = selectedPID
		t.versions = versions
		t.refreshSidebar()
		t.refreshSheet()
	})
}

func (t *TUI) refreshSidebar() {
	// Preserve the user's list position across refreshes. The agent order is
	// stable (first-seen from the PID-descending process list), so the old
	// index still maps to the same row unless the list shrank, in which case
	// we clamp.
	prev := t.sidebarLst.GetCurrentItem()

	t.sidebarLst.Clear()

	// Connected agents, deduplicated by name (one row per agent). The version
	// line and the settings entry live in the pinned bottom of the sidebar.
	agents := make([]string, 0, len(t.processes))
	seen := make(map[string]bool, len(t.processes))
	for _, p := range t.processes {
		if !seen[p.Agent] {
			seen[p.Agent] = true
			agents = append(agents, p.Agent)
		}
	}
	selectedAgent := ""
	for _, p := range t.processes {
		if p.ParentPID == t.selectedProcessPID {
			selectedAgent = p.Agent
			break
		}
	}

	if len(agents) == 0 {
		t.sidebarLst.AddItem(noBridgeText, "", 0, nil)
	} else {
		for _, agent := range agents {
			prefix := "  "
			if agent == selectedAgent {
				prefix = "> "
			}
			// tview.List does not support dynamic color tags; rely on the "> "
			// marker and per-process color conveyed via the status button.
			t.sidebarLst.AddItem(prefix+agent,
				"", 0, func() {
					t.pages.SwitchToPage(pageSheet)
					t.app.SetFocus(t.sheetTree)
				})
		}
	}

	if n := t.sidebarLst.GetItemCount(); n > 0 {
		if prev >= n {
			prev = n - 1
		}
		t.sidebarLst.SetCurrentItem(prev)
	}
	t.updateStatusBar()
}

func (t *TUI) refreshSheet() {
	// Preserve the selected session across the rebuild below: remember its
	// reference before the tree is replaced, then reselect the matching node.
	var wantRef string
	if cur := t.sheetTree.GetCurrentNode(); cur != nil {
		wantRef, _ = cur.GetReference().(string)
	}

	root := tview.NewTreeNode("").SetColor(tcell.ColorDefault)

	// Header button shows the selected OpenCode process; pressing Enter opens
	// the process picker. "(+N)" appears when more processes exist.
	if t.selectedProcessPID > 0 {
		color := tcell.ColorWhite
		label := fmt.Sprintf("opencode (PID: %d)", t.selectedProcessPID)
		for idx, p := range t.processes {
			if p.ParentPID == t.selectedProcessPID {
				color = colorForBridge(idx)
			}
		}
		if extra := len(t.processes) - 1; extra > 0 {
			label = fmt.Sprintf("opencode (PID: %d) (+%d)", t.selectedProcessPID, extra)
		}
		t.sheetHdr.SetLabel(label)
		t.sheetHdr.SetLabelColor(color)
	} else {
		t.sheetHdr.SetLabel("opencode (no process)")
		t.sheetHdr.SetLabelColor(tcell.ColorWhite)
	}

	if len(t.snapshot) == 0 {
		root.AddChild(tview.NewTreeNode("(no sessions yet)"))
	} else {
		for _, n := range t.snapshot {
			root.AddChild(t.buildTreeNode(n))
		}
	}
	t.sheetTree.SetRoot(root).SetCurrentNode(root)
	if wantRef != "" {
		if node := findNodeByRef(root, wantRef); node != nil {
			t.sheetTree.SetCurrentNode(node)
		}
	}
}

// findNodeByRef returns the first node in the subtree whose reference matches
// ref, or nil. The session node is visited before its children, so a
// matched reference always resolves to the main node, not its info child.
func findNodeByRef(n *tview.TreeNode, ref string) *tview.TreeNode {
	if r, _ := n.GetReference().(string); r == ref {
		return n
	}
	for _, c := range n.GetChildren() {
		if found := findNodeByRef(c, ref); found != nil {
			return found
		}
	}
	return nil
}

// buildTreeNode converts a sheet node (and its subtree) to a two-line tree
// node: the first line is the colored status block plus the session name, the
// second (dimmed) line carries the session metrics with status first.
func (t *TUI) buildTreeNode(n *sheet.Node) *tview.TreeNode {
	tn := tview.NewTreeNode(nodeLabel(n)).
		SetColor(statusColor(n)).
		SetExpanded(true).
		SetReference(n.SessionID)

	info := tview.NewTreeNode(metaLine(n)).
		SetTextStyle(tcell.StyleDefault.Background(tcell.ColorLightGray).Foreground(tcell.ColorBlack)).
		SetReference(n.SessionID)
	tn.AddChild(info)

	for _, c := range n.Children {
		tn.AddChild(t.buildTreeNode(c))
	}
	return tn
}

// handleKey is the global input capture. Quit on q / Ctrl-C; back on b / Esc;
// open the process picker from anywhere with o.
func (t *TUI) handleKey(event *tcell.EventKey) *tcell.EventKey {
	if event.Key() == tcell.KeyCtrlC {
		t.app.Stop()
		return nil
	}
	if event.Key() == tcell.KeyEscape {
		// If the info modal is showing, close it and refocus the status bar.
		if name, _ := t.modalPages.GetFrontPage(); name == pageInfo {
			t.closeInfoModal()
			return nil
		}
		// If picker is showing, close it.
		if name, _ := t.modalPages.GetFrontPage(); name == pagePicker {
			t.closePicker()
			return nil
		}
		// Settings (or error) → back to the sheet page.
		if name, _ := t.pages.GetFrontPage(); name != pageSheet {
			t.pages.SwitchToPage(pageSheet)
			t.app.SetFocus(t.sheetTree)
			return nil
		}
	}
	// Tab / Backtab cycle focus: list → tree → the two status buttons. The
	// settings page manages its own focus, so pass Tab/Backtab through there.
	if event.Key() == tcell.KeyTab {
		if name, _ := t.pages.GetFrontPage(); name == pageSettings {
			return event
		}
		t.focusNextTab()
		return nil
	}
	if event.Key() == tcell.KeyBacktab {
		if name, _ := t.pages.GetFrontPage(); name == pageSettings {
			return event
		}
		t.focusPrevTab()
		return nil
	}
	// Arrow keys move focus between the status-bar buttons when one is focused.
	if idx := t.statusBtnIndex(); idx >= 0 {
		switch event.Key() {
		case tcell.KeyRight, tcell.KeyDown:
			t.focusStatusBtn((idx + 1) % 2)
			return nil
		case tcell.KeyLeft, tcell.KeyUp:
			t.focusStatusBtn((idx + 1) % 2)
			return nil
		}
	}
	// While the settings page is front, its form/list manages its own keys;
	// global one-key shortcuts (q/b/o) would collide with typing in fields.
	if name, _ := t.pages.GetFrontPage(); name == pageSettings {
		return event
	}
	switch event.Rune() {
	case 'q', 'Q':
		t.app.Stop()
		return nil
	case 'o', 'O':
		t.showProcessPicker()
		return nil
	case 'b', 'B':
		if name, _ := t.pages.GetFrontPage(); name != pageSheet {
			t.pages.SwitchToPage(pageSheet)
			t.app.SetFocus(t.sidebarLst)
			return nil
		}
	}
	return event
}

// showProcessPicker opens the process selector overlay modal. The list shows
// every OpenCode process (parent PID) sorted by PID descending; pressing Enter
// switches the selection.
func (t *TUI) showProcessPicker() {
	t.mu.Lock()
	processes := t.processes
	selectedPID := t.selectedProcessPID
	t.mu.Unlock()

	t.pickerList.Clear()
	t.pickerList.SetTitle(" Select OpenCode Process ")

	for _, p := range processes {
		mainText := fmt.Sprintf("opencode (PID: %d)", p.ParentPID)
		prefix := "  "
		if p.ParentPID == selectedPID {
			prefix = "> "
		}
		pid := p.ParentPID
		// tview.List does not support dynamic color tags; use the "> " marker.
		t.pickerList.AddItem(prefix+mainText,
			"", 0, func() {
				t.closePicker()
				if t.onBridgeSelect != nil {
					t.onBridgeSelect(pid)
				}
			})
	}

	if t.pickerList.GetItemCount() == 0 {
		t.pickerList.AddItem("<no process>", "", 0, func() {
			t.closePicker()
		})
	}

	t.modalPages.ShowPage(pagePicker)
	t.app.SetFocus(t.pickerList)
}

// closePicker hides the process picker and returns to the sheet page.
func (t *TUI) closePicker() {
	t.modalPages.HidePage(pagePicker)
	t.pages.SwitchToPage(pageSheet)
	t.app.SetFocus(t.sidebarLst)
}

// showInfoModal opens the version-info placeholder overlay.
func (t *TUI) showInfoModal(text string) {
	t.infoModal.SetText(text)
	t.modalPages.ShowPage(pageInfo)
	t.app.SetFocus(t.infoModal)
}

// closeInfoModal hides the info modal and refocuses the status button bar.
func (t *TUI) closeInfoModal() {
	t.modalPages.HidePage(pageInfo)
	t.focusStatusBtn(t.infoReturnBtn)
}

// bridgeVersion returns the OpenCode agent's version from the versions map, or
// "?" when unknown.
func (t *TUI) bridgeVersion() string {
	if t.versions != nil {
		if v, ok := t.versions["opencode"]; ok && v != "" {
			return v
		}
	}
	return "?"
}

// focusStatusBtn moves focus to the status-bar button at the given index
// (wrapping mod 2).
func (t *TUI) focusStatusBtn(idx int) {
	switch idx % 2 {
	case 0:
		t.app.SetFocus(t.statusProcBtn)
	default:
		t.app.SetFocus(t.statusBridgeBtn)
	}
}

// statusBtnIndex returns the index of the status-bar button currently holding
// focus, or -1 when none does.
func (t *TUI) statusBtnIndex() int {
	switch {
	case t.statusProcBtn.HasFocus():
		return 0
	case t.statusBridgeBtn.HasFocus():
		return 1
	}
	return -1
}

// focusNextTab walks focus forward: sidebar → session tree → the two status
// buttons → back to the sidebar. Page switches follow the target.
func (t *TUI) focusNextTab() {
	switch {
	case t.sidebarLst.HasFocus():
		t.pages.SwitchToPage(pageSheet)
		t.app.SetFocus(t.sheetTree)
	case t.sheetTree.HasFocus():
		t.app.SetFocus(t.statusProcBtn)
	case t.statusProcBtn.HasFocus():
		t.app.SetFocus(t.statusBridgeBtn)
	case t.statusBridgeBtn.HasFocus():
		t.app.SetFocus(t.sidebarSettingsBtn)
	case t.sidebarSettingsBtn.HasFocus():
		t.app.SetFocus(t.sidebarLst)
	default:
		t.app.SetFocus(t.statusProcBtn)
	}
}

// focusPrevTab walks focus backward, the reverse of focusNextTab.
func (t *TUI) focusPrevTab() {
	switch {
	case t.sidebarSettingsBtn.HasFocus():
		t.app.SetFocus(t.statusBridgeBtn)
	case t.statusBridgeBtn.HasFocus():
		t.app.SetFocus(t.statusProcBtn)
	case t.statusProcBtn.HasFocus():
		t.pages.SwitchToPage(pageSheet)
		t.app.SetFocus(t.sheetTree)
	case t.sheetTree.HasFocus():
		t.pages.SwitchToPage(pageSheet)
		t.app.SetFocus(t.sidebarLst)
	case t.sidebarLst.HasFocus():
		t.app.SetFocus(t.statusBridgeBtn)
	default:
		t.app.SetFocus(t.statusBridgeBtn)
	}
}

// updateStatusBar refreshes the status-bar button labels. Callers are
// expected to hold no locks; it runs on the tview main goroutine.
func (t *TUI) updateStatusBar() {
	if t.selectedProcessPID > 0 {
		color := tcell.ColorWhite
		label := fmt.Sprintf("opencode (PID: %d)", t.selectedProcessPID)
		for idx, p := range t.processes {
			if p.ParentPID == t.selectedProcessPID {
				color = colorForBridge(idx)
			}
		}
		if extra := len(t.processes) - 1; extra > 0 {
			label = fmt.Sprintf("opencode (PID: %d) (+%d)", t.selectedProcessPID, extra)
		}
		t.statusProcBtn.SetLabel(label)
		t.statusProcBtn.SetLabelColor(color)
	} else {
		t.statusProcBtn.SetLabel("opencode (no process)")
		t.statusProcBtn.SetLabelColor(tcell.ColorWhite)
	}

	t.statusBridgeBtn.SetLabel(fmt.Sprintf("bridge v%s", t.bridgeVersion()))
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

// nodeLabel renders the first tree line: a status-colored block followed by
// the session name (falling back to the session ID).
func nodeLabel(n *sheet.Node) string {
	name := n.SessionName
	if name == "" {
		name = n.SessionID
	}
	return "■ " + name
}

// metaLine renders the second, dimmed tree line with status first.
func metaLine(n *sheet.Node) string {
	return fmt.Sprintf("status=%s | quiet=%s | idle=%s | reminded=%d/%d",
		statusLabel(n),
		formatDuration(n.QuietSeconds),
		formatDuration(n.LastActivityAgo),
		n.ReminderedCount, defaultReminderLimit)
}

// formatNodeText renders a node as a two-line string (name, then metrics).
// Kept for tests and tooling that want a single string representation.
func formatNodeText(n *sheet.Node) string {
	return nodeLabel(n) + "\n" + metaLine(n)
}

// statusLabel maps the internal LastQueryStatus to a human-readable status:
// paused wins over everything, missing maps to deleted, else running/archived.
func statusLabel(n *sheet.Node) string {
	if n.PausedAt > 0 {
		return "paused"
	}
	switch n.LastQueryStatus {
	case "not_found":
		return "deleted"
	case "ok", "":
		return "running"
	default:
		return n.LastQueryStatus // archived, error, ...
	}
}

// statusColor picks the tree-line color for a session: gray for missing
// (deleted/archived), yellow for paused, red for over-quiet or error,
// green for a healthy running session.
func statusColor(n *sheet.Node) tcell.Color {
	if n.MissingAt > 0 {
		return tcell.ColorGray
	}
	if n.PausedAt > 0 {
		return tcell.ColorYellow
	}
	if needsAttention(n) {
		return tcell.ColorRed
	}
	if n.LastQueryStatus == "error" {
		return tcell.ColorRed
	}
	return tcell.ColorGreen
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
