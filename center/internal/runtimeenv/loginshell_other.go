//go:build !darwin

package runtimeenv

import "time"

// probeLoginShell 在非 macOS 平台是空实现：ImportLoginShell 会在
// runtime.GOOS 检查处提前返回，这里只为让包在所有平台都能编译（探测用到
// Setpgid / kill 进程组，是 unix 专属能力）。
func probeLoginShell(string, time.Duration) ([]byte, bool) {
	return nil, false
}
