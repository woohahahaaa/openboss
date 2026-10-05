package app

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// TestServicePlistContents 断言 LaunchAgent 的关键契约：登录自启（RunAtLoad）、
// 崩溃重拉（KeepAlive）、执行的目标是 boss serve、日志落到 center.log。
func TestServicePlistContents(t *testing.T) {
	got := servicePlistContents("/Users/x/bin/boss", "/Users/x/.openboss/log/center.log")
	for _, want := range []string{
		"<string>com.openboss.wogo</string>",
		"<string>/Users/x/bin/boss</string>",
		"<string>serve</string>",
		"<key>RunAtLoad</key>",
		"<key>KeepAlive</key>",
		"<string>/Users/x/.openboss/log/center.log</string>",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("plist missing %q:\n%s", want, got)
		}
	}
}

// TestServicePlistEscapesXML 断言路径里的 XML 保留字符被转义（& 在路径里合法，
// 不转义会让整份 plist 解析失败）。
func TestServicePlistEscapesXML(t *testing.T) {
	got := servicePlistContents("/Users/a&b/bin/boss", "/Users/a&b/log")
	if strings.Contains(got, "a&b") {
		t.Fatalf("raw & not escaped:\n%s", got)
	}
	if !strings.Contains(got, "a&amp;b") {
		t.Fatalf("escaped path missing:\n%s", got)
	}
}

// TestServicePlistLint 让 plutil 真正解析一遍生成的 plist：launchd 对格式
// 是零容忍的，字符串断言挡不住结构错误。
func TestServicePlistLint(t *testing.T) {
	plutil, err := exec.LookPath("plutil")
	if err != nil {
		t.Skip("plutil not available")
	}
	path := filepath.Join(t.TempDir(), "test.plist")
	if err := os.WriteFile(path, []byte(servicePlistContents("/Users/x&y/bin/boss", "/tmp/center.log")), 0o644); err != nil {
		t.Fatalf("write plist: %v", err)
	}
	if out, err := exec.Command(plutil, "-lint", path).CombinedOutput(); err != nil {
		t.Fatalf("plutil -lint: %v: %s", err, out)
	}
}
