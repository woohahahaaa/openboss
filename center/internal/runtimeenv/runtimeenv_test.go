package runtimeenv

import (
	"os"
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
