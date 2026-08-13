package tui

import (
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/gdamore/tcell/v2"
	"github.com/rivo/tview"
	"github.com/woohahahaaa/wogo/central/internal/config"
	"github.com/woohahahaaa/wogo/central/internal/wsserver"
)

// Keys of the sub-panels hosted inside the settings page's right content area.
const (
	settingsPanelStatus = "status"
	settingsPanelPlugin = "plugin"
	settingsPanelConfig = "config"
	settingsPanelPrompt = "prompt"
)

// settingsMenuWidth is the fixed width of the settings sub-menu.
const settingsMenuWidth = 18

// settingsPanel is one sub-panel of the settings page: the page primitive
// registered in content plus its first focusable widget (nil when read-only).
type settingsPanel struct {
	name  string
	page  tview.Primitive
	focus tview.Primitive
}

// buildSettingsPage constructs the system settings page. It is called by
// tui.build() and registered in t.pages under pageSettings. The settings
// sub-menu lives in the sidebar list (sidebarMode == modeSettings); this page
// hosts only the three content panels and hands them to the TUI so the sidebar
// menu can switch between them.
func buildSettingsPage(t *TUI) tview.Primitive {
	statusView := buildStatusPanel(t)
	pluginPage, pluginList := buildPluginPanel()
	configForm := buildConfigPanel(func() { t.app.SetFocus(t.sidebarLst) })
	promptPanel, promptFocus := buildPromptPanel(t)

	panels := []settingsPanel{
		{name: settingsPanelStatus, page: statusView},
		{name: settingsPanelPlugin, page: pluginPage, focus: pluginList},
		{name: settingsPanelConfig, page: configForm, focus: configForm},
		{name: settingsPanelPrompt, page: promptPanel, focus: promptFocus},
	}

	content := tview.NewPages()
	for _, p := range panels {
		content.AddPage(p.name, p.page, true, false)
	}
	content.SwitchToPage(settingsPanelStatus)
	t.settingsContent = content
	t.settingsPanels = panels

	// Tab/Backtab/Left on a panel's focusable returns focus to the sidebar
	// menu. tview delivers key events to the focused primitive only, so the
	// capture must live on each focusable panel, not on the page root.
	for _, p := range panels {
		if p.focus == nil {
			continue
		}
		if f, ok := p.focus.(interface {
			SetInputCapture(func(*tcell.EventKey) *tcell.EventKey)
		}); ok {
			f.SetInputCapture(func(event *tcell.EventKey) *tcell.EventKey {
				switch event.Key() {
				case tcell.KeyTab, tcell.KeyBacktab, tcell.KeyLeft:
					t.app.SetFocus(t.sidebarLst)
					return nil
				}
				return event
			})
		}
	}

	// The sidebar switches here without moving focus; refresh the run-status
	// text and grab the sub-menu when the page becomes front so it is
	// keyboard-usable.
	t.pages.SetChangedFunc(func() {
		if name, _ := t.pages.GetFrontPage(); name == pageSettings {
			statusView.SetText(settingsStatusText(t))
			t.app.SetFocus(t.sidebarLst)
		}
	})
	return content
}

// buildStatusPanel renders the run-status overview as a read-only TextView.
func buildStatusPanel(t *TUI) *tview.TextView {
	view := tview.NewTextView().
		SetDynamicColors(true).
		SetWordWrap(true)
	view.SetBorder(true).SetTitle(" 运行状态 ")
	view.SetText(settingsStatusText(t))
	return view
}

// settingsStatusText assembles the run-status page content from the current
// TUI state and the on-disk config.
func settingsStatusText(t *TUI) string {
	var b strings.Builder
	fmt.Fprintf(&b, "[::b]运行状态[-]\n\n")
	fmt.Fprintf(&b, "WOGO Central 版本: v%s\n", wogoVersion)
	if cfg, err := config.Load(); err != nil || cfg.Port == 0 {
		b.WriteString("端口: unknown\n")
	} else {
		fmt.Fprintf(&b, "端口: %d\n", cfg.Port)
	}
	if len(t.processes) == 0 {
		b.WriteString("无已连接 Agent\n")
	} else {
		fmt.Fprintf(&b, "已连接进程: %d\n", len(t.processes))
		fmt.Fprintf(&b, "Agent 列表: %s\n", strings.Join(distinctAgents(t.processes), ", "))
	}
	if len(t.versions) == 0 {
		b.WriteString("bridge 版本: 未知\n")
	} else {
		for _, agent := range sortedKeys(t.versions) {
			fmt.Fprintf(&b, "%s: v%s\n", agent, t.versions[agent])
		}
	}
	return b.String()
}

// distinctAgents returns the distinct, sorted agent names of the given processes.
func distinctAgents(procs []wsserver.ProcessSummary) []string {
	seen := make(map[string]bool, len(procs))
	agents := make([]string, 0, len(procs))
	for _, p := range procs {
		if p.Agent == "" || seen[p.Agent] {
			continue
		}
		seen[p.Agent] = true
		agents = append(agents, p.Agent)
	}
	sort.Strings(agents)
	return agents
}

// sortedKeys returns the keys of m in sorted order.
func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// pluginInfo is one entry of the built-in plugin catalog.
type pluginInfo struct {
	name   string
	status string
}

// pluginCatalog lists the known WOGO plugins and their install/dev status.
var pluginCatalog = []pluginInfo{
	{name: "opencode", status: "已安装"},
	{name: "opencl", status: "未开发"},
}

// buildPluginPanel shows the built-in plugins on the left and a detail view on
// the right; selecting a plugin fills the detail view. It returns the panel
// plus the focusable plugin list.
func buildPluginPanel() (tview.Primitive, *tview.List) {
	list := tview.NewList()
	list.SetBorder(true).SetTitle(" 插件 ")
	list.SetSecondaryTextColor(tcell.ColorGray)
	list.SetSelectedStyle(focusStyle).SetSelectedFocusOnly(true)
	list.SetFocusFunc(func() { setFocusBorder(list, true) })
	list.SetBlurFunc(func() { setFocusBorder(list, false) })

	detail := tview.NewTextView().
		SetDynamicColors(true).
		SetWordWrap(true)
	detail.SetBorder(true).SetTitle(" 详情 ")

	for _, p := range pluginCatalog {
		name := p.name
		list.AddItem(p.name, p.status, 0, func() {
			detail.SetText(pluginDetail(name))
		})
	}

	return tview.NewFlex().
		AddItem(list, 24, 0, true).
		AddItem(detail, 0, 1, false), list
}

// pluginDetail returns the detail text shown for the named plugin.
func pluginDetail(name string) string {
	switch name {
	case "opencode":
		return "插件: opencode\n" +
			"安装状态: [green]已安装[-]\n" +
			"\n[重新安装]\n" +
			"  [blue]自动安装[-]（可用）\n" +
			"  [gray]手动安装（暂未开发）[-]\n"
	default:
		return "插件: " + name + "\n安装状态: 未开发\n暂未开发\n"
	}
}

// buildConfigPanel renders the global-variable editor as a Form. Each config
// field becomes one row: the title on the left, an editable number on the
// right, and the help text as a gray line below. The 保存 button validates
// every value against the field's Min/Max range and persists via config.Save.
func buildConfigPanel(back func()) *tview.Form {
	fields := config.Fields()

	cfg := config.Defaults()
	if loaded, err := config.Load(); err == nil {
		cfg = loaded
	}

	backToMenu := func(event *tcell.EventKey) *tcell.EventKey {
		if event.Key() == tcell.KeyLeft && back != nil {
			back()
			return nil
		}
		return event
	}

	form := tview.NewForm()
	inputs := make([]*tview.InputField, 0, len(fields))
	for _, f := range fields {
		// The form places the label on the left and the input field right
		// after it; a wide enough field keeps the current value visible.
		input := tview.NewInputField().
			SetLabel(f.Label).
			SetText(strconv.Itoa(f.Get(cfg))).
			SetFieldWidth(12).
			SetAcceptanceFunc(digitsOnly)
		form.AddFormItem(input)
		input.SetInputCapture(backToMenu)
		inputs = append(inputs, input)
		if f.Help != "" {
			form.AddTextView("", "[gray]"+f.Help+"[-]", 0, 1, true, false)
		}
	}

	path := "unknown"
	if p, err := config.Path(); err == nil {
		path = p
	}
	form.AddTextView("", "[gray]配置文件: "+path+"，也可直接编辑该文件[-]", 0, 1, true, false)
	msg := form.GetFormItem(form.GetFormItemCount() - 1).(*tview.TextView)

	form.AddButton("保存", func() {
		next := cfg
		for i, f := range fields {
			v, err := parseIntField(inputs[i].GetText(), f.Min, f.Max)
			if err != nil {
				msg.SetText("[red]保存失败：" + f.Label + " " + err.Error() + "[-]")
				return
			}
			f.Set(&next, v)
		}
		if err := config.Save(next); err != nil {
			msg.SetText("[red]保存失败: " + err.Error() + "[-]")
			return
		}
		cfg = next
		msg.SetText("[green]已保存（重启 central 后生效）[-]")
	})
	if b := form.GetButton(form.GetButtonCount() - 1); b != nil {
		b.SetInputCapture(backToMenu)
	}

	form.SetButtonActivatedStyle(buttonFocusStyle)
	form.SetBorder(true).SetTitle(" 全局变量配置 ")
	form.SetFocusFunc(func() { setFocusBorder(form, true) })
	form.SetBlurFunc(func() { setFocusBorder(form, false) })
	return form
}

// digitsOnly is the input-field accept function: only empty or all-digit text
// is accepted, so the save step can always Atoi the values.
func digitsOnly(textToCheck string, _ rune) bool {
	if textToCheck == "" {
		return true
	}
	for _, r := range textToCheck {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// parseIntField parses a form value and checks it against the field range.
// min/max of 0 mean unbounded on that side.
func parseIntField(str string, min, max int) (int, error) {
	if strings.TrimSpace(str) == "" {
		return 0, fmt.Errorf("不能为空")
	}
	v, err := strconv.Atoi(str)
	if err != nil {
		return 0, fmt.Errorf("必须为数字")
	}
	if min > 0 && v < min {
		return 0, fmt.Errorf("不能小于 %d", min)
	}
	if max > 0 && v > max {
		return 0, fmt.Errorf("不能大于 %d", max)
	}
	return v, nil
}

// loadReminderTemplate reads the reminder template from the on-disk config,
// falling back to the built-in default when unreadable.
func loadReminderTemplate() string {
	cfg, err := config.Load()
	if err != nil || cfg.ReminderText == "" {
		return config.DefaultReminderText
	}
	return cfg.ReminderText
}

// promptHint explains the %d placeholders usable inside the reminder template.
const promptHint = "[gray]占位符：%d 依次代表 [::b]静默分钟数[-][gray]、[::b]本次提醒序号[-][gray]、[::b]提醒上限[-][gray]。换行直接输入回车即可。[-]"

// buildPromptPanel renders the reminder-text editor panel: a read-only preview
// on top and an 编辑 button that opens the full-screen editing overlay. It
// returns the panel plus the focusable button.
func buildPromptPanel(t *TUI) (tview.Primitive, *tview.Button) {
	preview := tview.NewTextView().
		SetDynamicColors(true).
		SetWordWrap(true)
	preview.SetBorder(true).SetTitle(" 当前提示语 ")

	editBtn := tview.NewButton("✎ 编辑提示语")
	editBtn.SetActivatedStyle(buttonFocusStyle)
	editBtn.SetSelectedFunc(func() { t.openPromptEditor(preview) })
	editBtn.SetFocusFunc(func() { setFocusBorder(editBtn, true) })
	editBtn.SetBlurFunc(func() { setFocusBorder(editBtn, false) })

	hint := tview.NewTextView().
		SetDynamicColors(true).
		SetWordWrap(true)
	hint.SetText(promptHint)

	panel := tview.NewFlex().SetDirection(tview.FlexRow).
		AddItem(preview, 0, 1, false).
		AddItem(hint, 2, 0, false).
		AddItem(editBtn, 3, 0, false)

	t.refreshPromptPreview(preview)
	return panel, editBtn
}

// refreshPromptPreview reloads the reminder template from disk into preview.
func (t *TUI) refreshPromptPreview(preview *tview.TextView) {
	preview.SetText(loadReminderTemplate())
}
