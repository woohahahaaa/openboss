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
	"github.com/woohahahaaa/wogo/central/internal/config"
	"github.com/woohahahaaa/wogo/central/internal/sheet"
	"github.com/woohahahaaa/wogo/central/internal/wsserver"
)

const (
	pageSheet    = "sheet"
	pageError    = "error"
	pageSettings = "settings"
	pagePicker   = "picker"
	pageInfo     = "info"
	pageEditor   = "editor"
	noBridgeText = "<no bridge connected>"
	sidebarWidth = 24
	errLogHeight = 5
	statusHeight = 1
	// defaultReminderLimit is the cap used for the on-screen ratio; the real
	// cap lives in the reminder queue. Kept here to avoid a config import.
	defaultReminderLimit = 10
	// connectedWindow is the age below which a bridge is shown as "connected"
	// rather than "last seen Xs ago". Updates arrive every poll cycle, so any
	// gap larger than this is real staleness.
	connectedWindow = 2 * time.Second

	wogoVersion = "0.1.2"

	// Sidebar modes: the left column either lists the connected agents or, while
	// the settings page is open, becomes the settings sub-menu.
	modeAgents   = "agents"
	modeSettings = "settings"
)

// overlayMask is the dim layer behind the full-screen modals. tcell carries no
// alpha channel, so a solid black layer stands in for the 60% mask.
const overlayMask = tcell.ColorBlack

// focusBgColor dims the focused sheet-tree node's background. tcell colors
// carry no alpha channel (terminals ignore it), so dark gray stands in for
// translucency. Only the sheet tree uses it; buttons, lists and form fields
// rely on the outer border (focusBorderColor) so focus never changes their
// label or background color.
const focusBgColor = tcell.ColorDarkSlateGray

// focusBorderColor highlights the outer border of the focused element.
const focusBorderColor = tcell.ColorAqua

// focusStyle is the shared "has focus" style. It is intentionally identical to
// the default style: focus is conveyed solely by setFocusBorder (outer border
// color) and other indicators (e.g. the ">" marker on List items). Callers
// that still want to apply focusStyle can do so without changing visual state.
var focusStyle = tcell.StyleDefault

// buttonFocusStyle is the focus highlight applied to buttons. Lists, form
// fields and the sheet tree do not use it; they rely on the outer border or
// their own selection style so focus never bleeds into background/foreground.
var buttonFocusStyle = tcell.StyleDefault.
	Background(tcell.ColorLightGray).
	Foreground(tcell.ColorBlack).
	Bold(true).
	Underline(true)

// borderStyler is the interface of tview primitives that expose border styling.
type borderStyler interface {
	SetBorder(bool) tview.Primitive
	SetBorderAttributes(tcell.AttrMask) tview.Primitive
	SetBorderColor(tcell.Color) tview.Primitive
}

// setFocusBorder applies or clears the bold outline on a focused element. The
// "outer stroke" is a bold, colored border that only shows while the element
// holds focus, so the user can see exactly which region is selected.
func setFocusBorder(p tview.Primitive, focused bool) {
	bs, ok := p.(borderStyler)
	if !ok {
		return
	}
	if focused {
		bs.SetBorder(true)
		bs.SetBorderAttributes(tcell.AttrBold)
		bs.SetBorderColor(focusBorderColor)
	} else {
		bs.SetBorderAttributes(tcell.AttrNone)
	}
}

// TUI is the top-level TUI handle. Construct with New, drive with Update,
// run with Run, stop with Stop.
type TUI struct {
	app *tview.Application

	pages      *tview.Pages
	sidebarLst *tview.List
	sheetTree  *tview.TreeView
	errorView  *tview.TextView
	errLog     *tview.TextView

	// Pinned bottom of the sidebar: version line and the settings entry.
	sidebarVerText     *tview.TextView
	sidebarSettingsBtn *tview.Button

	// sidebarMode decides what the sidebar list renders: the connected agents
	// (modeAgents) or the settings sub-menu (modeSettings).
	sidebarMode string
	// settingsContent and settingsPanels expose the settings page's content
	// Pages and sub-panels so the sidebar menu can switch and focus them.
	settingsContent *tview.Pages
	settingsPanels  []settingsPanel

	// Focusable bottom status bar: one Button per status item.
	statusBar       *tview.Flex
	statusProcBtn   *tview.Button
	statusBridgeBtn *tview.Button

	// Overlays hosted on the root pages: process picker and version info.
	modalPages *tview.Pages
	pickerList *tview.List
	infoModal  *tview.Modal
	// status-bar button index to refocus when the info modal closes.
	infoReturnBtn int
	// Full-screen reminder-text editor overlay.
	promptEditor  *tview.TextArea
	promptPreview *tview.TextView

	mu       sync.Mutex
	snapshot []*sheet.Node
	// lastTreeKey is the structural fingerprint of the last rendered snapshot.
	// A matching key on the next poll means only numeric metrics changed, so
	// the tree is updated in place instead of rebuilt (preserving selection).
	lastTreeKey string
	// processes holds the distinct Openclaw processes (parent PIDs) for the
	// picker and the top header.
	processes          []wsserver.ProcessSummary
	selectedProcessPID int
	versions           map[string]string
	nowFn              func() time.Time // overridable for tests

	onBridgeSelect func(pid int)

	logCh   <-chan string
	logDone chan struct{}

	// navTargets holds the focusable regions for directional navigation.
	navTargets []navTarget
}

// New constructs a TUI. logCh is the channel the app writes system errors to
// (the TUI displays them in the bottom strip). Pass nil to skip the watcher.
func New(logCh <-chan string) *TUI {
	t := &TUI{
		app:         tview.NewApplication(),
		nowFn:       time.Now,
		logCh:       logCh,
		logDone:     make(chan struct{}),
		lastTreeKey: "\x00", // sentinel so the first refresh always builds
		sidebarMode: modeAgents,
	}
	t.build()
	return t
}

// SetOnBridgeSelect registers a callback invoked when the user selects an
// Openclaw process from the picker modal. The callback receives the selected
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
	t.sidebarLst.SetSelectedStyle(focusStyle).SetSelectedFocusOnly(true)
	t.sidebarLst.SetFocusFunc(func() { setFocusBorder(t.sidebarLst, true) })
	t.sidebarLst.SetBlurFunc(func() { setFocusBorder(t.sidebarLst, false) })
	t.sidebarLst.SetInputCapture(func(event *tcell.EventKey) *tcell.EventKey {
		// In settings mode the sidebar IS the settings menu: Right/Tab move
		// focus into the right-hand panel, arrows and Enter stay with the list.
		if t.sidebarMode != modeSettings {
			return event
		}
		switch event.Key() {
		case tcell.KeyRight, tcell.KeyTab, tcell.KeyBacktab:
			if name, _ := t.settingsContent.GetFrontPage(); name != "" {
				t.selectSettingsPanel(name)
			}
			return nil
		}
		return event
	})

	t.sidebarVerText = tview.NewTextView().
		SetDynamicColors(true).
		SetTextAlign(tview.AlignCenter).
		SetText(" WOGO Central v" + wogoVersion)
	t.sidebarSettingsBtn = tview.NewButton("⚙ 系统设置")
	t.sidebarSettingsBtn.SetActivatedStyle(buttonFocusStyle)
	t.sidebarSettingsBtn.SetFocusFunc(func() { setFocusBorder(t.sidebarSettingsBtn, true) })
	t.sidebarSettingsBtn.SetBlurFunc(func() { setFocusBorder(t.sidebarSettingsBtn, false) })
	t.sidebarSettingsBtn.SetSelectedFunc(func() {
		t.enterSettingsMode()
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

	// sheetPage: session tree; its title shows the selected agent and PID, and
	// the picker opens via 'o' or the status button.
	t.sheetTree = tview.NewTreeView()
	t.sheetTree.SetBorder(true).SetTitle("Sessions")
	t.sheetTree.SetGraphics(true)
	t.sheetTree.SetRoot(tview.NewTreeNode("(empty)"))
	t.sheetTree.SetFocusFunc(func() {
		setFocusBorder(t.sheetTree, true)
		t.applyTreeFocusStyle(true)
	})
	t.sheetTree.SetBlurFunc(func() {
		setFocusBorder(t.sheetTree, false)
		t.applyTreeFocusStyle(false)
	})

	// errorPage: full-screen error message.
	t.errorView = tview.NewTextView().
		SetDynamicColors(true).
		SetTextAlign(tview.AlignCenter)
	t.errorView.SetBorder(true).SetTitle(" Error ")

	// Pages container.
	t.pages = tview.NewPages()
	t.pages.AddPage(pageSheet, t.sheetTree, true, true)
	t.pages.AddPage(pageError, t.errorView, true, false)
	t.pages.AddPage(pageSettings, buildSettingsPage(t), true, false)

	// Focusable bottom status bar: one Button per status item. Tab/arrows move
	// focus between them; Enter triggers each item's action.
	t.statusProcBtn = tview.NewButton("Openclaw (no process)")
	t.statusProcBtn.SetActivatedStyle(buttonFocusStyle)
	t.statusProcBtn.SetFocusFunc(func() { setFocusBorder(t.statusProcBtn, true) })
	t.statusProcBtn.SetBlurFunc(func() { setFocusBorder(t.statusProcBtn, false) })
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
	t.statusBridgeBtn.SetActivatedStyle(buttonFocusStyle)
	t.statusBridgeBtn.SetFocusFunc(func() { setFocusBorder(t.statusBridgeBtn, true) })
	t.statusBridgeBtn.SetBlurFunc(func() { setFocusBorder(t.statusBridgeBtn, false) })
	t.statusBridgeBtn.SetSelectedFunc(func() {
		t.infoReturnBtn = 1
		t.showInfoModal(t.bridgeInfoText())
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
	t.pickerList.SetSelectedStyle(focusStyle).SetSelectedFocusOnly(true)
	t.pickerList.SetFocusFunc(func() { setFocusBorder(t.pickerList, true) })
	t.pickerList.SetBlurFunc(func() { setFocusBorder(t.pickerList, false) })
	t.pickerList.SetDoneFunc(func() {
		t.closePicker()
	})

	// Version-info modal, shown when the status bridge button is pressed.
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

	// Wrap root in a Pages so we can overlay the picker and the info modal. The
	// overlays are full-screen pages (mask + centered content + top-left back).
	t.modalPages = tview.NewPages()
	t.modalPages.AddPage("root", root, true, true)
	t.modalPages.AddPage(pagePicker, t.buildOverlay(t.pickerList, t.closePicker), true, false)
	t.modalPages.AddPage(pageInfo, t.buildOverlay(t.infoModal, t.closeInfoModal), true, false)
	t.modalPages.AddPage(pageEditor, t.buildPromptEditor(), true, false)

	t.app.SetRoot(t.modalPages, true).SetInputCapture(t.handleKey)
	t.refreshSidebar()

	// Register focusable regions for directional navigation.
	t.registerNav("sidebar", t.sidebarLst)
	t.registerNav("sidebar-settings", t.sidebarSettingsBtn)
	t.registerNav("sheet", t.sheetTree)
	t.registerNav("status-proc", t.statusProcBtn)
	t.registerNav("status-bridge", t.statusBridgeBtn)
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

	// Settings mode: the sidebar becomes the settings sub-menu with a "← 返回"
	// escape hatch on top; the right content pages switch via the items.
	if t.sidebarMode == modeSettings {
		t.sidebarLst.SetTitle(" 设置 ")
		t.sidebarLst.AddItem("← 返回", "", 0, func() { t.leaveSettingsMode() })
		t.sidebarLst.AddItem("运行状态", "", 0, func() { t.selectSettingsPanel(settingsPanelStatus) })
		t.sidebarLst.AddItem("插件管理", "", 0, func() { t.selectSettingsPanel(settingsPanelPlugin) })
		t.sidebarLst.AddItem("全局变量配置", "", 0, func() { t.selectSettingsPanel(settingsPanelConfig) })
		t.sidebarLst.AddItem("提示语设置", "", 0, func() { t.selectSettingsPanel(settingsPanelPrompt) })
	} else {
		t.sidebarLst.SetTitle(" 已连接 Agent ")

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
				// marker to show the selected agent.
				t.sidebarLst.AddItem(prefix+agent,
					"", 0, func() {
						t.pages.SwitchToPage(pageSheet)
						t.app.SetFocus(t.sheetTree)
					})
			}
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

// enterSettingsMode switches the sidebar to the settings menu and shows the
// settings page with the menu focused.
func (t *TUI) enterSettingsMode() {
	t.sidebarMode = modeSettings
	t.refreshSidebar()
	t.pages.SwitchToPage(pageSettings)
	t.app.SetFocus(t.sidebarLst)
}

// leaveSettingsMode restores the sidebar to the connected-agents list and
// returns to the sheet page. It is the "← 返回" entry of the settings menu.
func (t *TUI) leaveSettingsMode() {
	t.sidebarMode = modeAgents
	t.refreshSidebar()
	t.pages.SwitchToPage(pageSheet)
	t.app.SetFocus(t.sidebarLst)
}

// selectSettingsPanel switches the settings content to the named panel and
// focuses its first focusable widget, falling back to the sidebar menu.
func (t *TUI) selectSettingsPanel(name string) {
	if t.settingsContent != nil {
		t.settingsContent.SwitchToPage(name)
	}
	for _, p := range t.settingsPanels {
		if p.name == name && p.focus != nil {
			t.app.SetFocus(p.focus)
			return
		}
	}
	t.app.SetFocus(t.sidebarLst)
}

func (t *TUI) refreshSheet() {
	// The title always reflects the selected process.
	t.sheetTree.SetTitle(sheetTitle(t.processes, t.selectedProcessPID))

	// Incremental refresh: when the session hierarchy is unchanged, update the
	// existing nodes' text in place so selection and expansion survive the poll.
	// Only rebuild when the structure actually changed.
	key := treeKey(t.snapshot)
	if key == t.lastTreeKey {
		t.updateSheetTreeInPlace()
		return
	}
	t.lastTreeKey = key

	// Preserve the selected session across the rebuild below: remember its
	// reference before the tree is replaced, then reselect the matching node.
	var wantRef string
	if cur := t.sheetTree.GetCurrentNode(); cur != nil {
		wantRef, _ = cur.GetReference().(string)
	}

	root := tview.NewTreeNode("").SetColor(tcell.ColorDefault)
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
	t.applyTreeFocusStyle(t.sheetTree.HasFocus())
}

// sheetTitle renders the sheet page title: the selected agent's display name
// and PID, or just "Sessions" when no process is selected.
func sheetTitle(processes []wsserver.ProcessSummary, selectedPID int) string {
	for _, p := range processes {
		if p.ParentPID == selectedPID {
			return fmt.Sprintf("%s (PID: %d) Sessions", displayAgentName(p.Agent), selectedPID)
		}
	}
	return "Sessions"
}

// displayAgentName capitalizes the first letter of an agent name for display.
// "opencode" is special-cased to its brand capitalization (Openclaw).
func displayAgentName(name string) string {
	if name == "opencode" {
		return "Openclaw"
	}
	if name == "" {
		return name
	}
	return strings.ToUpper(name[:1]) + name[1:]
}

// treeKey returns a structural fingerprint of a snapshot forest: each node's
// session id, parent id and child count. Numeric metrics (idle/quiet/reminded)
// are excluded so metric-only changes yield the same key and avoid a rebuild.
func treeKey(roots []*sheet.Node) string {
	var b strings.Builder
	var walk func(n *sheet.Node, parentID string)
	walk = func(n *sheet.Node, parentID string) {
		if n == nil {
			return
		}
		b.WriteString(n.SessionID)
		b.WriteByte('|')
		b.WriteString(parentID)
		b.WriteByte('|')
		fmt.Fprintf(&b, "%d", len(n.Children))
		b.WriteByte(';')
		for _, c := range n.Children {
			walk(c, n.SessionID)
		}
	}
	for _, r := range roots {
		walk(r, "")
	}
	return b.String()
}

// updateSheetTreeInPlace refreshes text and colors of the existing tree without
// rebuilding, preserving selection and expansion. Called only when the
// fingerprint matches, so tree structure maps 1:1 to the snapshot: a node's
// children[0] is its info line, children[1..] are its session children.
func (t *TUI) updateSheetTreeInPlace() {
	root := t.sheetTree.GetRoot()
	if root == nil {
		return
	}
	rootChildren := root.GetChildren()
	var walk func(tn *tview.TreeNode, n *sheet.Node)
	walk = func(tn *tview.TreeNode, n *sheet.Node) {
		tn.SetText(nodeLabel(n))
		tn.SetColor(statusColor(n))
		kids := tn.GetChildren()
		if len(kids) > 0 {
			kids[0].SetText(metaLine(n))
		}
		for i, c := range n.Children {
			if i+1 < len(kids) {
				walk(kids[i+1], c)
			}
		}
	}
	for i, r := range t.snapshot {
		if i < len(rootChildren) {
			walk(rootChildren[i], r)
		}
	}
	// SetColor resets selectedTextStyle; re-apply so the highlight matches focus.
	t.applyTreeFocusStyle(t.sheetTree.HasFocus())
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

// applyTreeFocusStyle shows the selection highlight on the tree's current node
// only while the tree has focus; on blur the node falls back to its normal
// style so other widgets do not stay highlighted.
func (t *TUI) applyTreeFocusStyle(focused bool) {
	if n := t.sheetTree.GetCurrentNode(); n != nil {
		if focused {
			n.SetSelectedTextStyle(treeSelectedStyle(n))
		} else {
			n.SetSelectedTextStyle(n.GetTextStyle())
		}
	}
}

// treeSelectedStyle highlights a tree node without overwriting its status
// color: the node's own foreground is kept, the background dims, and the text
// is underlined. Info lines (dimmed metrics) use the generic focus style;
// they are the only tree lines that do not start with the "■ " session marker.
func treeSelectedStyle(n *tview.TreeNode) tcell.Style {
	if !strings.HasPrefix(n.GetText(), "■ ") {
		return focusStyle
	}
	fg, _, _ := n.GetTextStyle().Decompose()
	return tcell.StyleDefault.Bold(true).Foreground(fg).Background(focusBgColor)
}

// buildTreeNode converts a sheet node (and its subtree) to a two-line tree
// node: the first line is the colored status block plus the session name, the
// second (dimmed) line carries the session metrics with status first.
func (t *TUI) buildTreeNode(n *sheet.Node) *tview.TreeNode {
	tn := tview.NewTreeNode(nodeLabel(n)).
		SetColor(statusColor(n)).
		SetExpanded(true).
		SetReference(n.SessionID)
	tn.SetSelectedTextStyle(treeSelectedStyle(tn))

	info := tview.NewTreeNode(metaLine(n)).
		SetTextStyle(tcell.StyleDefault.Background(tcell.ColorLightGray).Foreground(tcell.ColorBlack)).
		SetReference(n.SessionID)
	info.SetSelectedTextStyle(focusStyle)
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
		// If the prompt editor is showing, close it.
		if name, _ := t.modalPages.GetFrontPage(); name == pageEditor {
			t.closePromptEditor()
			return nil
		}
		// Settings (or error) → back to the sheet page.
		if name, _ := t.pages.GetFrontPage(); name != pageSheet {
			t.pages.SwitchToPage(pageSheet)
			t.app.SetFocus(t.sheetTree)
			if t.sidebarMode == modeSettings {
				t.sidebarMode = modeAgents
				t.refreshSidebar()
			}
			return nil
		}
	}
	// Tab / Backtab cycle focus: list → tree → the two status buttons. The
	// settings page manages its own focus, and a modal overlay owns its keys,
	// so pass Tab/Backtab through in both cases.
	if event.Key() == tcell.KeyTab {
		if name, _ := t.modalPages.GetFrontPage(); name != "root" {
			return event
		}
		if name, _ := t.pages.GetFrontPage(); name == pageSettings {
			return event
		}
		t.focusNextTab()
		return nil
	}
	if event.Key() == tcell.KeyBacktab {
		if name, _ := t.modalPages.GetFrontPage(); name != "root" {
			return event
		}
		if name, _ := t.pages.GetFrontPage(); name == pageSettings {
			return event
		}
		t.focusPrevTab()
		return nil
	}
	// Directional navigation: let the focused widget handle arrows first when it
	// can move internally, else jump to the nearest region in that direction.
	switch event.Key() {
	case tcell.KeyUp, tcell.KeyDown, tcell.KeyLeft, tcell.KeyRight:
		// The settings page manages its own internal navigation.
		if name, _ := t.pages.GetFrontPage(); name == pageSettings {
			return event
		}
		// A modal overlay (picker/info) owns its keys while open.
		if name, _ := t.modalPages.GetFrontPage(); name != "root" {
			return event
		}
		if f := t.app.GetFocus(); f != nil && canHandle(f, event.Key()) {
			return event
		}
		t.navigateDir(dirFromKey(event.Key()))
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
			if t.sidebarMode == modeSettings {
				t.sidebarMode = modeAgents
				t.refreshSidebar()
			}
			return nil
		}
	}
	return event
}

// showProcessPicker opens the process selector overlay modal. The list shows
// every Openclaw process (parent PID) sorted by PID descending; pressing Enter
// switches the selection.
func (t *TUI) showProcessPicker() {
	t.mu.Lock()
	processes := t.processes
	selectedPID := t.selectedProcessPID
	t.mu.Unlock()

	t.pickerList.Clear()
	t.pickerList.SetTitle(" Select Openclaw Process ")

	for _, p := range processes {
		mainText := fmt.Sprintf("Openclaw (PID: %d)", p.ParentPID)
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

// showInfoModal opens the version-info overlay.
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

// buildOverlay wraps content in a full-screen dark layer: a black box masks
// the widgets underneath, the content sits centered, and a "← 返回" button is
// pinned at the top-left. back runs when the button is activated (Esc also
// closes the overlay from handleKey).
func (t *TUI) buildOverlay(content tview.Primitive, back func()) tview.Primitive {
	backBtn := tview.NewButton("← 返回")
	backBtn.SetActivatedStyle(buttonFocusStyle)
	backBtn.SetSelectedFunc(back)
	backBtn.SetFocusFunc(func() { setFocusBorder(backBtn, true) })
	backBtn.SetBlurFunc(func() { setFocusBorder(backBtn, false) })

	black := tview.NewBox().SetBackgroundColor(overlayMask)
	header := tview.NewFlex().
		AddItem(backBtn, 8, 0, true).
		AddItem(black, 0, 1, false)
	centerCol := tview.NewFlex().SetDirection(tview.FlexRow).
		AddItem(black, 0, 1, false).
		AddItem(content, 0, 3, true).
		AddItem(black, 0, 1, false)
	center := tview.NewFlex().
		AddItem(black, 0, 1, false).
		AddItem(centerCol, 0, 3, true).
		AddItem(black, 0, 1, false)
	// Full-screen column: the header row carries the back button, the center
	// row holds the content; the black boxes cover every remaining cell.
	return tview.NewFlex().SetDirection(tview.FlexRow).
		AddItem(header, 1, 0, false).
		AddItem(center, 0, 1, true)
}

// buildPromptEditor constructs the full-screen reminder-text editor overlay.
// The layout reuses buildOverlay's mask + top-left back; the centered content
// is a titled TextArea (multi-line typing) above a 保存 button. 保存 writes the
// edited text into the shared config table and refreshes the settings preview.
func (t *TUI) buildPromptEditor() tview.Primitive {
	t.promptEditor = tview.NewTextArea()
	t.promptEditor.SetWrap(true).
		SetBorder(true).
		SetTitle(" 编辑提示语（%d = 分钟数 / 提醒序号 / 提醒上限） ")
	t.promptEditor.SetBorderColor(focusBorderColor)
	t.promptEditor.SetBackgroundColor(overlayMask)

	saveBtn := tview.NewButton(" 保存 ")
	saveBtn.SetActivatedStyle(buttonFocusStyle)
	saveBtn.SetSelectedFunc(func() { t.savePromptEditor() })
	saveBtn.SetFocusFunc(func() { setFocusBorder(saveBtn, true) })
	saveBtn.SetBlurFunc(func() { setFocusBorder(saveBtn, false) })

	col := tview.NewFlex().SetDirection(tview.FlexRow).
		AddItem(t.promptEditor, 0, 1, true).
		AddItem(saveBtn, 3, 0, false)
	return t.buildOverlay(col, t.closePromptEditor)
}

// openPromptEditor loads the current reminder template into the editor and
// shows the full-screen overlay, focusing the text area for typing.
func (t *TUI) openPromptEditor(preview *tview.TextView) {
	t.promptPreview = preview
	t.promptEditor.SetText(loadReminderTemplate(), true)
	t.modalPages.ShowPage(pageEditor)
	t.app.SetFocus(t.promptEditor)
}

// closePromptEditor hides the editor overlay and returns focus to the settings
// sidebar menu.
func (t *TUI) closePromptEditor() {
	t.modalPages.HidePage(pageEditor)
	t.app.SetFocus(t.sidebarLst)
}

// savePromptEditor persists the edited reminder template into the shared config
// table, refreshes the settings preview, and closes the overlay.
func (t *TUI) savePromptEditor() {
	next := config.Defaults()
	if cfg, err := config.Load(); err == nil {
		next = cfg
	}
	next.ReminderText = t.promptEditor.GetText()
	if err := config.Save(next); err != nil {
		t.errorView.SetText("保存提示语失败: " + err.Error())
		t.pages.SwitchToPage(pageError)
		return
	}
	if t.promptPreview != nil {
		t.refreshPromptPreview(t.promptPreview)
	}
	t.closePromptEditor()
}

// bridgeVersion returns the Openclaw agent's version from the versions map, or
// "?" when unknown.
func (t *TUI) bridgeVersion() string {
	if t.versions != nil {
		if v, ok := t.versions["opencode"]; ok && v != "" {
			return v
		}
	}
	return "?"
}

// bridgeInfoText assembles the version-info modal text from live TUI state:
// the bridge version, central version, connected process count, the currently
// selected process, and the connected agent names.
func (t *TUI) bridgeInfoText() string {
	var b strings.Builder
	b.WriteString("OpenCode bridge v" + t.bridgeVersion() + "\n")
	fmt.Fprintf(&b, "中央服务: v%s\n", wogoVersion)
	fmt.Fprintf(&b, "连接进程: %d 个\n", len(t.processes))
	selectedAgent := ""
	for _, p := range t.processes {
		if p.ParentPID == t.selectedProcessPID {
			selectedAgent = p.Agent
			break
		}
	}
	if selectedAgent != "" && t.selectedProcessPID > 0 {
		fmt.Fprintf(&b, "当前进程: %s (PID: %d)\n", displayAgentName(selectedAgent), t.selectedProcessPID)
	} else {
		b.WriteString("当前进程: 无\n")
	}
	if agents := distinctAgents(t.processes); len(agents) > 0 {
		fmt.Fprintf(&b, "已连接 Agent: %s\n", strings.Join(agents, ", "))
	} else {
		b.WriteString("已连接 Agent: 无\n")
	}
	return b.String()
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
		label := fmt.Sprintf("Openclaw (PID: %d)", t.selectedProcessPID)
		if extra := len(t.processes) - 1; extra > 0 {
			label = fmt.Sprintf("Openclaw (PID: %d) (+%d)", t.selectedProcessPID, extra)
		}
		t.statusProcBtn.SetLabel(label)
	} else {
		t.statusProcBtn.SetLabel("Openclaw (no process)")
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

// metaLine renders the second, dimmed tree line: status first, then the
// quiet/idle durations, then the model name (when set). A session already
// being reminded shows "reminding x/y" (count against the cap); paused wins.
func metaLine(n *sheet.Node) string {
	status := statusLabel(n)
	reminding := n.PausedAt <= 0 && n.ReminderedCount > 0
	if reminding {
		status = fmt.Sprintf("reminding %d/%d", n.ReminderedCount, defaultReminderLimit)
	}
	idle := formatDuration(n.LastActivityAgo)
	if status != "running" && !reminding {
		// Idle time only accrues for live sessions (running) or ones being
		// reminded; paused/deleted/archived/error sessions freeze it at 0s.
		idle = "0s"
	}
	line := fmt.Sprintf("%s | %s/%s",
		status,
		idle,
		formatDuration(n.QuietSeconds))
	if n.Model != "" {
		line += " | " + n.Model
	}
	return line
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
