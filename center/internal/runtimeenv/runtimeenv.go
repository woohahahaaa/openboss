// Package runtimeenv 修补 GUI 启动场景下的进程环境：Finder 双击 / launchd
// 启动的进程只继承 /usr/bin:/bin:/usr/sbin:/sbin 这种极简 PATH，
// exec.LookPath("opencode")、exec.LookPath("codex") 这类探测会失灵，
// 即使工具其实已经装在机器上。ImportLoginShell 先从登录 shell 把 rc 里
// export 的变量和 shell 脚本拼出的 PATH 补进来（仅 macOS，终端启动自跳过），
// EnsurePath 再把本机真实存在的常见安装目录追加进 PATH，只增不删、不改变
// 原有顺序。
package runtimeenv

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	// loginShellTimeout 是登录 shell 探测的硬上限：rc 文件里可能有交互式
	// 阻塞（read 提示、等待输入），启动流程绝不能被它卡住——超时就整组
	// kill 并静默降级。
	loginShellTimeout = 3 * time.Second
	// shellEnvSentinel 把 env 输出和 rc 的欢迎语/echo/插件提示隔开：只取
	// 两个 sentinel 之间的内容，其余全是噪音。长固定串，正常 rc 不会撞上。
	shellEnvSentinel = "___WOGO_LOGIN_SHELL_ENV_6f2a9c17___"
)

// ImportLoginShell 从用户登录 shell 导入当前进程缺失的环境变量：Finder /
// launchd 启动看不到 .zshrc 里 export 的密钥，也看不到 nvm/volta 这类由
// shell 脚本拼出来的 PATH 目录（EnsurePath 的固定目录白名单救不了）。
//
// 只在 macOS 生效；进程看起来来自终端（TERM 非空或 stdout 是终端）时直接
// 跳过——终端场景环境本来就齐全，探测只会引入 rc 差异。返回值 imported 是
// 补入的变量数、probed 表示确实跑过登录 shell（false = 跳过或探测失败），
// 调用方可据此打一条计数日志；变量的值绝不落日志。
func ImportLoginShell() (imported int, probed bool) {
	if runtime.GOOS != "darwin" {
		return 0, false
	}
	if isTerminalLaunch(os.Getenv("TERM"), stdoutIsTTY()) {
		return 0, false
	}
	shell := loginShellPath()
	if shell == "" {
		return 0, false
	}
	raw, ok := probeLoginShell(shell, loginShellTimeout)
	if !ok {
		return 0, false
	}
	return applyShellEnv(parseShellEnv(string(raw)), os.LookupEnv, os.Setenv), true
}

// isTerminalLaunch 判断进程是否从终端启动。注入 stdout 判定让纯函数可单测；
// TERM 非空是更廉价的第一信号（终端里 TERM 必定存在）。
func isTerminalLaunch(term string, stdoutTTY bool) bool {
	return term != "" || stdoutTTY
}

// stdoutIsTTY reports whether stdout is attached to a terminal. 字符设备判定
// 之外再排除 /dev/null：GUI（Finder/launchd）启动时 stdout 常指向它，而它
// 也是字符设备——误判会让探测在最需要它的场景被跳过。
func stdoutIsTTY() bool {
	info, err := os.Stdout.Stat()
	if err != nil || info.Mode()&os.ModeCharDevice == 0 {
		return false
	}
	if nullInfo, err := os.Stat(os.DevNull); err == nil && os.SameFile(info, nullInfo) {
		return false
	}
	return true
}

// loginShellPath 选探测用的登录 shell：$SHELL 指向可执行文件时优先，否则按
// 存在性回退 /bin/zsh、/bin/bash（macOS 自带）。空 = 没有可用 shell。
func loginShellPath() string {
	if sh := os.Getenv("SHELL"); sh != "" && executableFile(sh) {
		return sh
	}
	for _, candidate := range []string{"/bin/zsh", "/bin/bash"} {
		if executableFile(candidate) {
			return candidate
		}
	}
	return ""
}

// executableFile reports whether path is a file with an execute bit set.
func executableFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir() && info.Mode()&0o111 != 0
}

// parseShellEnv 只取两个 sentinel 之间的 env 内容：rc 里的 echo、欢迎语、
// 插件提示即使混进 stdout 也会被区间排除。返回 key→value（重复 key 后者
// 覆盖前者）；缺任一侧 sentinel、空输出都返回 nil——一律静默降级。
func parseShellEnv(raw string) map[string]string {
	start := strings.Index(raw, shellEnvSentinel)
	if start < 0 {
		return nil
	}
	rest := raw[start+len(shellEnvSentinel):]
	end := strings.Index(rest, shellEnvSentinel)
	if end < 0 {
		return nil
	}
	vars := map[string]string{}
	for _, line := range strings.Split(rest[:end], "\n") {
		line = strings.TrimRight(line, "\r")
		eq := strings.Index(line, "=")
		if eq <= 0 {
			continue
		}
		vars[line[:eq]] = line[eq+1:]
	}
	return vars
}

// applyShellEnv 只补缺失、不覆盖：shell 环境里当前进程已有的 key 一概跳过
// （显式设置优先于 rc），PATH 例外走目录级合并。lookup/set 注入让单测不碰
// 真实进程环境。返回补入/更新的变量数。
func applyShellEnv(vars map[string]string, lookup func(string) (string, bool), set func(string, string) error) int {
	imported := 0
	for key, val := range vars {
		if key == "" {
			continue
		}
		if key == "PATH" {
			current, _ := lookup("PATH")
			merged := mergePathValue(current, val)
			if merged == "" || merged == current {
				continue
			}
			if set("PATH", merged) == nil {
				imported++
			}
			continue
		}
		if _, exists := lookup(key); exists {
			continue
		}
		if set(key, val) == nil {
			imported++
		}
	}
	return imported
}

// mergePathValue 合并两边 PATH：现有条目与其顺序不动，shell 独有条目按 shell
// 顺序追加。两边都不丢、不重复、不产生空条目。现有在前是为了不改变已在
// PATH 中工具的解析顺序（工具遮挡由用户 rc 自己的顺序决定）；GUI 场景现有
// PATH 只是 launchd 的极简值，追加已是净收益。
func mergePathValue(current, shellPath string) string {
	seen := map[string]bool{}
	var parts []string
	add := func(raw string) {
		for _, entry := range strings.Split(raw, string(os.PathListSeparator)) {
			if entry == "" || seen[entry] {
				continue
			}
			seen[entry] = true
			parts = append(parts, entry)
		}
	}
	add(current)
	add(shellPath)
	return strings.Join(parts, string(os.PathListSeparator))
}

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
