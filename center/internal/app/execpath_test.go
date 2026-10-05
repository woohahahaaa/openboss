//go:build !windows

package app

import (
	"os"
	"path/filepath"
	"testing"
)

// TestResolveExePathFollowsSymlink 断言符号链接会被跟进到真实文件：EYE 插件
// 按 <exe目录>/EYE 查找，停在链接路径会让安装目录找错、插件装不上。
// 注意 macOS 的 /var 本身就指向 /private/var，期望值必须同样过一遍
// EvalSymlinks，不能拿 t.TempDir() 的原始路径硬比。
func TestResolveExePathFollowsSymlink(t *testing.T) {
	dir := t.TempDir()
	real := filepath.Join(dir, "real-boss")
	if err := os.WriteFile(real, []byte("x"), 0o755); err != nil {
		t.Fatalf("write real file: %v", err)
	}
	link := filepath.Join(dir, "link-boss")
	if err := os.Symlink(real, link); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	want, err := filepath.EvalSymlinks(real)
	if err != nil {
		t.Fatalf("eval real path: %v", err)
	}
	if got := resolveExePath(link); got != want {
		t.Fatalf("resolveExePath(%q) = %q, want %q", link, got, want)
	}
	if got := resolveExePath(want); got != want {
		t.Fatalf("resolveExePath(%q) = %q, want unchanged", want, got)
	}
}
