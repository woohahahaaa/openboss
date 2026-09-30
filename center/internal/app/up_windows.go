//go:build windows

package app

import (
	"errors"
	"fmt"
	"os"
	"os/exec"

	"golang.org/x/sys/windows"
)

// applyDetach 让守护进程脱离双击它的资源管理器/壳：DETACHED_PROCESS 不带
// 控制台，CREATE_NEW_PROCESS_GROUP + CREATE_NO_WINDOW 保证壳退出、窗口关闭
// 都不会波及守护（windowsgui 构建连 stderr 都没有，detach 后由守护自己把
// 子进程 stdout/stderr 接进日志文件）。常量取自 golang.org/x/sys/windows，
// 与 lock 包同一依赖，go.mod 不动。
func applyDetach(cmd *exec.Cmd) {
	cmd.SysProcAttr = &windows.SysProcAttr{
		CreationFlags: windows.CREATE_NEW_PROCESS_GROUP | windows.DETACHED_PROCESS | windows.CREATE_NO_WINDOW,
	}
}

// processAlive 用 OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION) 探测进程；
// Windows 没有 kill(pid, 0) 语义，打开失败即视为已消失。
func processAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	_ = windows.CloseHandle(h)
	return true
}

// terminateProcess 终止进程。Windows 没有 SIGTERM：TerminateProcess 是唯一
// 手段（os.Process.Kill），serve 的状态有文件镜像，最多丢一个镜像窗口。
func terminateProcess(pid int) error {
	if pid <= 0 {
		return fmt.Errorf("up: invalid pid %d", pid)
	}
	proc, err := os.FindProcess(pid)
	if err != nil {
		// 进程已不存在：与 unix 分支的 ESRCH 同义。
		return nil
	}
	if err := proc.Kill(); err != nil && !errors.Is(err, os.ErrProcessDone) {
		return fmt.Errorf("up: terminate pid %d: %w", pid, err)
	}
	return nil
}
