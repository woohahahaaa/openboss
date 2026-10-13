//go:build darwin

package runtimeenv

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// writeFakeShell 写一个可执行脚本冒充登录 shell，用于注入探测路径：真实
// shell 不可控，测试要的是"探测器怎么处理这个进程"。
func writeFakeShell(t *testing.T, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "fake-shell")
	if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

// TestProbeLoginShellTimesOutKillsGroupAndDegrades 断言超时探测整组 kill、
// 返回 false 且不把启动流程卡住：sleep 脚本冒充 shell，探测应远早于它的
// sleep 结束就返回。
func TestProbeLoginShellTimesOutKillsGroupAndDegrades(t *testing.T) {
	shell := writeFakeShell(t, "#!/bin/sh\nsleep 30\n")
	start := time.Now()
	out, ok := probeLoginShell(shell, 200*time.Millisecond)
	if ok || out != nil {
		t.Fatalf("timed-out probe must degrade silently: ok=%v out=%q", ok, out)
	}
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Fatalf("probe was not killed in time: %v", elapsed)
	}
}

// TestProbeLoginShellReturnsStdout 断言成功路径原样带回 stdout；sentinel 区间
// 解析由 parseShellEnv 的单测覆盖，这里只验证启动、收集、退出码判定。超时给
// 足 10s：满负载（go test ./... 并行跑包）时进程启动可能远超 2s，收紧会把
// 环境抖动误报成探测失败。
func TestProbeLoginShellReturnsStdout(t *testing.T) {
	shell := writeFakeShell(t, "#!/bin/sh\nprintf %s "+shellEnvSentinel+"; env; printf %s "+shellEnvSentinel+"\n")
	out, ok := probeLoginShell(shell, 10*time.Second)
	if !ok {
		t.Fatal("probe failed on a well-behaved fake shell")
	}
	if !strings.Contains(string(out), shellEnvSentinel) {
		t.Fatalf("probe output misses the sentinel: %q", out)
	}
}

// TestProbeLoginShellFailsOnNonZeroExit 断言 shell 非 0 退出时静默降级，
// 不把半截输出当环境用。
func TestProbeLoginShellFailsOnNonZeroExit(t *testing.T) {
	shell := writeFakeShell(t, "#!/bin/sh\nexit 1\n")
	if out, ok := probeLoginShell(shell, 2*time.Second); ok || out != nil {
		t.Fatalf("non-zero exit must degrade silently: ok=%v out=%q", ok, out)
	}
}
