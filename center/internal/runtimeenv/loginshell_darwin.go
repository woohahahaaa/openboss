//go:build darwin

package runtimeenv

import (
	"bytes"
	"os/exec"
	"syscall"
	"time"
)

// probeLoginShell 以登录 + 交互模式跑一遍用户 shell，从 stdout 拿回 env：
//
//	"$SHELL" -lic 'printf %s <sentinel>; env; printf %s <sentinel>'
//
// -l 读登录脚本（.zprofile/.zlogin），-i 读交互脚本（.zshrc）——用户 export
// 的密钥、nvm/volta 拼出的 PATH 都在这里。stderr 丢弃：rc 报错和 -i 模式
// 的终端告警都是噪音；stdin 不给（交互 shell 不能等输入）。超时按进程组
// kill：rc 里 fork 的后台进程不能留成孤儿。任何失败都静默降级（ok=false），
// 调用方继续用现有环境。
func probeLoginShell(shell string, timeout time.Duration) ([]byte, bool) {
	cmd := exec.Command(shell, "-lic", "printf %s "+shellEnvSentinel+"; env; printf %s "+shellEnvSentinel)
	var out bytes.Buffer
	cmd.Stdout = &out
	// Setpgid：让 shell 单独成组，超时杀 -pid 时整组一起走。
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, false
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		if err != nil {
			return nil, false
		}
		return out.Bytes(), true
	case <-time.After(timeout):
		// 负 pid 表示进程组：只杀 shell 本身，rc fork 的子进程会留下。
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		<-done // 等 Wait 回来，不留僵尸
		return nil, false
	}
}
