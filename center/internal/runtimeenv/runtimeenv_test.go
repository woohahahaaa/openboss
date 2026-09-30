package runtimeenv

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// TestMissingDirsSkipsExistingDuplicatesAndMissingCandidates 断言补全只追加
// 「存在、不在 PATH、且候选内不重复」的目录。
func TestMissingDirsSkipsExistingDuplicatesAndMissingCandidates(t *testing.T) {
	exists := func(path string) bool {
		return path == "/opt/homebrew/bin" || path == "/usr/local/bin"
	}
	got := missingDirs("/usr/bin:/bin:/opt/homebrew/bin", []string{
		"/opt/homebrew/bin",  // 已在 PATH 中 → 跳过
		"/usr/local/bin",     // 存在且缺失 → 追加
		"/opt/homebrew/sbin", // 不存在 → 跳过
		"/usr/local/bin",     // 候选内重复 → 只追加一次
		"",                   // 空候选 → 跳过
	}, exists)
	want := []string{"/usr/local/bin"}
	if len(got) != len(want) || got[0] != want[0] {
		t.Fatalf("missingDirs = %v, want %v", got, want)
	}
}

// TestMissingDirsHandlesEmptyPath 断言 PATH 为空（launchd 极端情况）时
// 不会产出空条目，append 后仍是合法 PATH。
func TestMissingDirsHandlesEmptyPath(t *testing.T) {
	exists := func(string) bool { return true }
	got := missingDirs("", []string{"/usr/local/bin"}, exists)
	if len(got) != 1 || got[0] != "/usr/local/bin" {
		t.Fatalf("missingDirs = %v, want [/usr/local/bin]", got)
	}
}

// TestEnsurePathIsIdempotent 断言重复调用不产生重复条目（守护循环里
// serve 与 supervise 都会调用它）。
func TestEnsurePathIsIdempotent(t *testing.T) {
	t.Setenv("PATH", "/usr/bin:/bin")
	EnsurePath()
	first := os.Getenv("PATH")
	EnsurePath()
	if got := os.Getenv("PATH"); got != first {
		t.Fatalf("second EnsurePath changed PATH:\n first=%q\nsecond=%q", first, got)
	}
	seen := map[string]bool{}
	for _, entry := range strings.Split(first, string(os.PathListSeparator)) {
		if entry == "" {
			t.Fatalf("PATH contains empty entry: %q", first)
		}
		if seen[entry] {
			t.Fatalf("PATH contains duplicate entry %q: %q", entry, first)
		}
		seen[entry] = true
	}
}

// TestWellKnownDirsNonEmpty 断言候选列表不含空串（空串进 PATH 会变成当前目录）。
func TestWellKnownDirsNonEmpty(t *testing.T) {
	for _, dir := range wellKnownDirs() {
		if dir == "" {
			t.Fatal("wellKnownDirs contains an empty entry")
		}
	}
}

// TestIsTerminalLaunchSkipsOnTERMOrTTY 断言终端信号任一命中就跳过探测：
// TERM 非空是终端场景的第一信号，stdout 是终端是第二信号。
func TestIsTerminalLaunchSkipsOnTERMOrTTY(t *testing.T) {
	if !isTerminalLaunch("xterm-256color", false) {
		t.Fatal("non-empty TERM must count as a terminal launch")
	}
	if !isTerminalLaunch("", true) {
		t.Fatal("tty stdout must count as a terminal launch")
	}
	if isTerminalLaunch("", false) {
		t.Fatal("no TERM and no tty is not a terminal launch")
	}
}

// TestImportLoginShellSkipsTerminalLaunch 断言终端启动时导入整体跳过
// （probed=false、不碰环境）——终端场景行为必须和以前完全一致。
func TestImportLoginShellSkipsTerminalLaunch(t *testing.T) {
	t.Setenv("TERM", "xterm-256color")
	if imported, probed := ImportLoginShell(); imported != 0 || probed {
		t.Fatalf("terminal launch must skip the probe: imported=%d probed=%v", imported, probed)
	}
}

// TestParseShellEnvTakesOnlySentinelRegion 断言只取两个 sentinel 之间的
// env 内容：rc 欢迎语、单边 sentinel、空输出都解析为空（静默降级）。
func TestParseShellEnvTakesOnlySentinelRegion(t *testing.T) {
	s := shellEnvSentinel
	cases := []struct {
		name string
		raw  string
		want map[string]string
	}{
		{
			name: "normal output with rc noise on both sides",
			raw:  "welcome from rc\n" + s + "\nFOO=bar\nPATH=/a:/b\n" + s + "\ntrailing noise\n",
			want: map[string]string{"FOO": "bar", "PATH": "/a:/b"},
		},
		{
			name: "value contains equals signs",
			raw:  s + "TOKEN=a=b=c\n" + s,
			want: map[string]string{"TOKEN": "a=b=c"},
		},
		{
			name: "empty output",
			raw:  "",
			want: nil,
		},
		{
			name: "only opening sentinel",
			raw:  "noise " + s + " FOO=bar",
			want: nil,
		},
		{
			name: "only closing sentinel",
			raw:  "FOO=bar " + s,
			want: nil,
		},
		{
			name: "crlf and junk lines",
			raw:  s + "\r\nOK=1\r\nnot a var\r\n=novalue\r\n" + s,
			want: map[string]string{"OK": "1"},
		},
	}
	for _, tc := range cases {
		got := parseShellEnv(tc.raw)
		if len(got) != len(tc.want) {
			t.Fatalf("%s: parseShellEnv = %v, want %v", tc.name, got, tc.want)
		}
		for k, v := range tc.want {
			if got[k] != v {
				t.Fatalf("%s: %s = %q, want %q", tc.name, k, got[k], v)
			}
		}
	}
}

// TestApplyShellEnvOnlyFillsMissingAndMergesPath 断言合并策略：已有变量不
// 覆盖，缺失变量补入，PATH 目录级合并（现有在前、去重、不留空条目）。
func TestApplyShellEnvOnlyFillsMissingAndMergesPath(t *testing.T) {
	env := map[string]string{"EXISTING": "keep", "PATH": "/usr/bin:/bin"}
	lookup := func(k string) (string, bool) { v, ok := env[k]; return v, ok }
	set := func(k, v string) error { env[k] = v; return nil }
	n := applyShellEnv(map[string]string{
		"EXISTING":  "from-rc",                               // 已有 → 不覆盖
		"NEW_KEY":   "imported",                              // 缺失 → 补入
		"PATH":      "/opt/homebrew/bin:/usr/bin:/bin:/sbin", // 合并
		"EMPTY_KEY": "",                                      // 缺失但空值 → 照常补入
	}, lookup, set)
	if n != 3 {
		t.Fatalf("imported = %d, want 3", n)
	}
	if env["EXISTING"] != "keep" {
		t.Fatalf("existing var was overwritten: %q", env["EXISTING"])
	}
	if env["NEW_KEY"] != "imported" || env["EMPTY_KEY"] != "" {
		t.Fatalf("missing vars not imported: %v", env)
	}
	if want := "/usr/bin:/bin:/opt/homebrew/bin:/sbin"; env["PATH"] != want {
		t.Fatalf("PATH = %q, want %q", env["PATH"], want)
	}
}

// TestMergePathValueKeepsBothSidesWithoutDuplicatesOrEmpties 断言纯合并函数：
// 两边条目都不丢、不重复、不产生空条目，现有顺序在前。
func TestMergePathValueKeepsBothSidesWithoutDuplicatesOrEmpties(t *testing.T) {
	cases := []struct{ name, current, shellPath, want string }{
		{"shell-only entries appended", "/usr/bin:/bin", "/opt/homebrew/bin:/usr/bin:/sbin", "/usr/bin:/bin:/opt/homebrew/bin:/sbin"},
		{"empty current", "", "/a::/b:", "/a:/b"},
		{"empty shell path", "/a:", "", "/a"},
		{"both empty", "", "", ""},
	}
	for _, tc := range cases {
		if got := mergePathValue(tc.current, tc.shellPath); got != tc.want {
			t.Fatalf("%s: mergePathValue = %q, want %q", tc.name, got, tc.want)
		}
	}
}

// TestLoginShellPathPrefersExecutableSHELL 断言 $SHELL 指向可执行文件时优先，
// 否则回退到系统自带 shell（macOS 必有 /bin/zsh 或 /bin/bash）。
func TestLoginShellPathPrefersExecutableSHELL(t *testing.T) {
	script := filepath.Join(t.TempDir(), "myshell")
	if err := os.WriteFile(script, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SHELL", script)
	if got := loginShellPath(); got != script {
		t.Fatalf("loginShellPath = %q, want %q", got, script)
	}
	// 不可执行的 $SHELL 被忽略，走回退路径；Windows 没有 /bin/zsh|bash。
	t.Setenv("SHELL", filepath.Join(t.TempDir(), "missing"))
	if runtime.GOOS != "windows" && loginShellPath() == "" {
		t.Fatal("fallback shell not found on a non-Windows system")
	}
}
