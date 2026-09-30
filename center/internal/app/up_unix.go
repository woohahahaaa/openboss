//go:build unix

package app

import (
	"errors"
	"fmt"
	"os/exec"
	"syscall"
)

// applyDetach 让被 re-exec 的守护进程成为新会话首进程（Setsid），脱离控制
// 终端：启动它的 shell 退出、Finder 回收进程组都不会把它带走。
// 不设置 cmd.Stdin：os/exec 对 nil 的处理就是接 os.DevNull，正是要的
// 「stdin 接 /dev/null」。
func applyDetach(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
}

// processAlive 用 signal 0 探测进程是否存在：nil 表示存在，EPERM 表示存在
// 但属别的用户，ESRCH 表示已消失。
func processAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

// terminateProcess 发送 SIGTERM，让 serve 走正常关闭路径（信号处理器里
// cancel context，释放锁与状态文件）。进程已消失视为成功。
func terminateProcess(pid int) error {
	if pid <= 0 {
		return fmt.Errorf("up: invalid pid %d", pid)
	}
	if err := syscall.Kill(pid, syscall.SIGTERM); err != nil && !errors.Is(err, syscall.ESRCH) {
		return fmt.Errorf("up: kill(pid=%d, SIGTERM): %w", pid, err)
	}
	return nil
}
