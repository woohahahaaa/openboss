// Package runtimeenv 修补 GUI 启动场景下的进程环境：Finder 双击 / launchd
// 启动的进程只继承 /usr/bin:/bin:/usr/sbin:/sbin 这种极简 PATH，
// exec.LookPath("opencode")、exec.LookPath("codex") 这类探测会失灵，
// 即使工具其实已经装在机器上。EnsurePath 把本机真实存在的常见安装目录
// 追加进 PATH，只增不删、不改变原有顺序。
package runtimeenv

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// EnsurePath 把常见安装目录里「真实存在且不在 PATH 中」的条目追加到 PATH。
// 只动 PATH：cwd 依赖（仓库根解析、安装器输入收集）不在本函数的职责内。
func EnsurePath() {
	current := os.Getenv("PATH")
	missing := missingDirs(current, wellKnownDirs(), dirExists)
	if len(missing) == 0 {
		return
	}
	var parts []string
	if trimmed := strings.Trim(current, string(os.PathListSeparator)); trimmed != "" {
		parts = strings.Split(trimmed, string(os.PathListSeparator))
	}
	parts = append(parts, missing...)
	_ = os.Setenv("PATH", strings.Join(parts, string(os.PathListSeparator)))
}

// wellKnownDirs 返回各平台常见安装目录。Windows 双击本来就会继承用户
// PATH，这个修复主要救 macOS（launchd 极简 PATH），但两个平台都保持
// 「只追加实际存在的目录」这一安全语义。
func wellKnownDirs() []string {
	var dirs []string
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		// 用户级安装目录，两个平台通用。~/.opencode/bin 是 opencode
		// 官方安装脚本的默认落点，installer 的版本探测就靠它被看见。
		dirs = append(dirs,
			filepath.Join(home, ".opencode", "bin"),
			filepath.Join(home, ".local", "bin"),
			filepath.Join(home, ".bun", "bin"),
		)
	}
	switch runtime.GOOS {
	case "windows":
		if p := os.Getenv("LOCALAPPDATA"); p != "" {
			dirs = append(dirs, filepath.Join(p, "Programs"))
		}
		if p := os.Getenv("APPDATA"); p != "" {
			// npm -g 的默认全局 bin 目录。
			dirs = append(dirs, filepath.Join(p, "npm"))
		}
		if p := os.Getenv("ProgramFiles"); p != "" {
			dirs = append(dirs, filepath.Join(p, "nodejs"))
		}
	default:
		// macOS（Homebrew 两个前缀）与 Linux 常见全局安装目录。
		dirs = append(dirs,
			"/opt/homebrew/bin",
			"/opt/homebrew/sbin",
			"/usr/local/bin",
			"/usr/local/sbin",
		)
	}
	return dirs
}

// missingDirs 是补全逻辑的纯函数部分：exists 注入让单测不碰真实文件系统。
// 候选目录里已在 current 中声明、或本机不存在的都会被跳过；候选内部重复
// 也只保留第一次。
func missingDirs(current string, candidates []string, exists func(string) bool) []string {
	have := make(map[string]bool)
	if current != "" {
		for _, entry := range strings.Split(current, string(os.PathListSeparator)) {
			if entry != "" {
				have[entry] = true
			}
		}
	}
	var missing []string
	for _, dir := range candidates {
		if dir == "" || have[dir] || !exists(dir) {
			continue
		}
		have[dir] = true
		missing = append(missing, dir)
	}
	return missing
}

// dirExists reports whether path is an existing directory.
func dirExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}
