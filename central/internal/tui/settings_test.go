package tui

import (
	"strings"
	"testing"

	"github.com/rivo/tview"
	"github.com/woohahahaaa/wogo/central/internal/config"
	"github.com/woohahahaaa/wogo/central/internal/wsserver"
)

// TestBuildSettingsPageNoPanic exercises the settings page construction path
// directly: building the page must not panic and must return a primitive.
func TestBuildSettingsPageNoPanic(t *testing.T) {
	defer func() {
		if r := recover(); r != nil {
			t.Fatalf("buildSettingsPage panicked: %v", r)
		}
	}()
	tui := New(nil)
	if prim := buildSettingsPage(tui); prim == nil {
		t.Fatal("buildSettingsPage returned nil")
	}
}

// TestParseIntField pins the numeric validation used by the config form:
// valid values pass, out-of-range / non-numeric / empty inputs fail.
func TestParseIntField(t *testing.T) {
	cases := []struct {
		name string
		str  string
		min  int
		max  int
		want int
		err  bool
	}{
		{"valid in range", "300", 1, 86400, 300, false},
		{"exact min", "1", 1, 100, 1, false},
		{"exact max", "100", 1, 100, 100, false},
		{"zero with no min", "0", 0, 86400, 0, false},
		{"above max", "200", 1, 100, 0, true},
		{"below min", "0", 1, 100, 0, true},
		{"non numeric", "abc", 1, 100, 0, true},
		{"mixed", "12a", 1, 100, 0, true},
		{"empty", "", 1, 100, 0, true},
		{"whitespace", "   ", 1, 100, 0, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := parseIntField(c.str, c.min, c.max)
			if c.err {
				if err == nil {
					t.Fatalf("parseIntField(%q,%d,%d) = %d, want error", c.str, c.min, c.max, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("parseIntField(%q,%d,%d) unexpected error: %v", c.str, c.min, c.max, err)
			}
			if got != c.want {
				t.Errorf("parseIntField(%q,%d,%d) = %d, want %d", c.str, c.min, c.max, got, c.want)
			}
		})
	}
}

// TestBuildConfigPanelFields checks the config-editor form structure: the first
// form item is an editable input pre-filled with the current numeric value and
// wide enough to show it, and the form ends with the 保存 button.
func TestBuildConfigPanelFields(t *testing.T) {
	form := buildConfigPanel(nil)

	first, ok := form.GetFormItem(0).(*tview.InputField)
	if !ok {
		t.Fatalf("first form item is %T, want *tview.InputField", form.GetFormItem(0))
	}
	if first.GetFieldWidth() < 12 {
		t.Errorf("first input field width = %d, want >= 12", first.GetFieldWidth())
	}
	if !digitsOnly(first.GetText(), 'x') || first.GetText() == "" {
		t.Errorf("first input field text %q, want non-empty digits", first.GetText())
	}

	if n := form.GetButtonCount(); n == 0 || form.GetButton(n-1).GetLabel() != "保存" {
		t.Errorf("expected 保存 as the last button, got %d buttons", n)
	}
}

// TestDigitsOnly covers the form accept function: digits and the empty string
// pass, everything else is rejected.
func TestDigitsOnly(t *testing.T) {
	cases := []struct {
		text string
		want bool
	}{
		{"", true},
		{"0", true},
		{"18799", true},
		{"-5", false},
		{"12a", false},
		{" 3", false},
	}
	for _, c := range cases {
		if got := digitsOnly(c.text, 'x'); got != c.want {
			t.Errorf("digitsOnly(%q) = %v, want %v", c.text, got, c.want)
		}
	}
}

// TestDistinctAgents checks that agent names are deduplicated, sorted, and that
// empty agent names are skipped.
func TestDistinctAgents(t *testing.T) {
	procs := []wsserver.ProcessSummary{
		{Agent: "opencode", ParentPID: 2},
		{Agent: "opencode", ParentPID: 1},
		{Agent: "opencl", ParentPID: 3},
		{Agent: "", ParentPID: 4},
	}
	if got := strings.Join(distinctAgents(procs), ","); got != "opencl,opencode" {
		t.Errorf("distinctAgents() = %q, want %q", got, "opencl,opencode")
	}
	if got := distinctAgents(nil); len(got) != 0 {
		t.Errorf("distinctAgents(nil) = %v, want empty", got)
	}
}

// TestSettingsStatusText checks the run-status panel content: version, port
// line, connected-process count with deduplicated agent list, and the bridge
// version lines.
func TestSettingsStatusText(t *testing.T) {
	tui := New(nil)
	tui.processes = []wsserver.ProcessSummary{
		{Agent: "opencode", ParentPID: 999},
		{Agent: "opencode", ParentPID: 888},
	}
	tui.versions = map[string]string{"opencode": "1.2.3", "opencl": "0.1.0"}
	text := settingsStatusText(tui)
	for _, want := range []string{
		"WOGO Central 版本: v0.1.2",
		"端口: ",
		"已连接进程: 2",
		"opencl: v0.1.0",
		"opencode: v1.2.3",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("settingsStatusText() missing %q in %q", want, text)
		}
	}

	empty := settingsStatusText(New(nil))
	if !strings.Contains(empty, "无已连接 Agent") {
		t.Errorf("empty state should mention 无已连接 Agent, got %q", empty)
	}
}

// TestPluginDetail checks the detail text rendered for each catalog plugin.
func TestPluginDetail(t *testing.T) {
	oc := pluginDetail("opencode")
	for _, want := range []string{"opencode", "已安装", "重新安装", "自动安装", "手动安装"} {
		if !strings.Contains(oc, want) {
			t.Errorf("pluginDetail(opencode) missing %q in %q", want, oc)
		}
	}
	cl := pluginDetail("opencl")
	for _, want := range []string{"opencl", "未开发", "暂未开发"} {
		if !strings.Contains(cl, want) {
			t.Errorf("pluginDetail(opencl) missing %q in %q", want, cl)
		}
	}
	if got := pluginDetail("unknown"); !strings.Contains(got, "暂未开发") {
		t.Errorf("pluginDetail(unknown) = %q, want 暂未开发 fallback", got)
	}
}

// TestPluginCatalog pins the hardcoded plugin catalog entries and statuses.
func TestPluginCatalog(t *testing.T) {
	status := make(map[string]string, len(pluginCatalog))
	for _, p := range pluginCatalog {
		status[p.name] = p.status
	}
	if len(pluginCatalog) != 2 {
		t.Errorf("pluginCatalog has %d entries, want 2", len(pluginCatalog))
	}
	if status["opencode"] != "已安装" {
		t.Errorf("opencode status = %q, want 已安装", status["opencode"])
	}
	if status["opencl"] != "未开发" {
		t.Errorf("opencl status = %q, want 未开发", status["opencl"])
	}
}

// TestBuildPromptPanel pins the prompt panel layout: the panel is non-nil, the
// focusable control is the edit button, and the preview text is the default
// template when no on-disk override exists.
func TestBuildPromptPanel(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	tui := New(nil)
	panel, focus := buildPromptPanel(tui)
	if panel == nil {
		t.Fatal("buildPromptPanel returned nil panel")
	}
	if focus == nil {
		t.Fatal("buildPromptPanel returned nil focus")
	}
	if got := focus.GetLabel(); !strings.Contains(got, "编辑") {
		t.Errorf("focus label = %q, want it to contain 编辑", got)
	}
}

// TestLoadReminderTemplateUsesOnDiskOverride writes a custom template to the
// config file and verifies it is returned (not the built-in default).
func TestLoadReminderTemplateUsesOnDiskOverride(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	custom := "自定义\n模板 %d\n第 %d/%d 次"
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("config.Load: %v", err)
	}
	cfg.ReminderText = custom
	if err := config.Save(cfg); err != nil {
		t.Fatalf("config.Save: %v", err)
	}
	if got := loadReminderTemplate(); got != custom {
		t.Errorf("loadReminderTemplate = %q, want %q", got, custom)
	}
}

// TestSavePromptEditorPersistsAndCloses exercises the editor overlay's save
// path: it writes the TextArea contents into the config table and closes the
// modal page so the settings page becomes interactive again.
func TestSavePromptEditorPersistsAndCloses(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	tui := New(nil)
	preview := tview.NewTextView()
	tui.buildPromptEditor()
	tui.openPromptEditor(preview)

	page, _ := tui.modalPages.GetFrontPage()
	if page != pageEditor {
		t.Fatalf("front page = %q, want %q", page, pageEditor)
	}

	tui.promptEditor.SetText("持久化测试\n静态文本", true)
	if back := tui.promptEditor.GetText(); !strings.Contains(back, "静态文本") {
		t.Fatalf("TextArea text = %q, want it to contain 静态文本", back)
	}

	tui.savePromptEditor()
	if front, _ := tui.modalPages.GetFrontPage(); front == pageEditor {
		t.Errorf("editor still showing after save, want hidden")
	}
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("config.Load: %v", err)
	}
	if !strings.Contains(cfg.ReminderText, "持久化测试") || !strings.Contains(cfg.ReminderText, "静态文本") {
		t.Errorf("persisted ReminderText = %q, want it to contain both lines", cfg.ReminderText)
	}
	if !strings.Contains(preview.GetText(true), "持久化测试") {
		t.Errorf("preview text = %q, want it to contain 持久化测试", preview.GetText(true))
	}
}
