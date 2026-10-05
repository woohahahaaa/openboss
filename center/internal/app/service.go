package app

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/lock"
)

// `boss service` —— 把「常驻 + 崩溃重拉」交给平台自带的服务管理器：
// macOS 是 launchd（LaunchAgent）、Linux 是 systemd --user、Windows 是
// 任务计划。装好后每次登录自动启动，进程挂了由管理器拉起，不再依赖
// `boss up` 的 detached 守护。
//
// 动作：
//
//	install    写入单元文件并启动（幂等，重装会覆盖）
//	uninstall  停止并删除单元文件
//	start      启动已安装的服务
//	stop       暂停：单元文件保留，下次登录自动回来
//	status     查看服务与后端状态
//
// stop 接受 --quiet：没有实际动作时保持安静，alive.sh 接管本地栈前用它。
func runService(args []string) error {
	action := ""
	if len(args) > 0 {
		action = args[0]
		args = args[1:]
	}
	quiet := false
	for _, a := range args {
		switch a {
		case "--quiet", "-q":
			quiet = true
		default:
			return fmt.Errorf("boss service: unexpected argument %q", a)
		}
	}
	switch action {
	case "install":
		return serviceInstall()
	case "uninstall":
		return serviceUninstall()
	case "start":
		return serviceStart(false)
	case "stop":
		return serviceStop(quiet)
	case "status":
		return serviceStatus()
	case "", "help":
		printServiceUsage()
		return nil
	default:
		return fmt.Errorf("boss service: unknown action %q (expected: install | uninstall | start | stop | status)", action)
	}
}

func printServiceUsage() {
	fmt.Print(`boss service — autostart at login + restart on crash

Usage:
  boss service install      install and start the autostart service
  boss service uninstall    stop and remove it
  boss service start        start the installed service
  boss service stop         pause it (returns at next login; --quiet for scripts)
  boss service status       show service and backend state
`)
}

// serviceExecutable 返回服务单元要执行的路径。刻意不做符号链接解析：单元
// 指向用户/发行版给的稳定入口（例如 ~/.local/bin/openboss），升级只替换
// 真实文件，单元不用重装。
func serviceExecutable() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", fmt.Errorf("service: locate executable: %w", err)
	}
	if abs, err := filepath.Abs(exe); err == nil {
		exe = abs
	}
	return exe, nil
}

// printServiceBackend 打印后端健康与日志路径，三个平台的 status 共用。
func printServiceBackend() {
	if health, ok := probeHealth(); ok {
		fmt.Printf("backend: running (port %d, version %s)\n", health.Port, health.Version)
	} else {
		fmt.Println("backend: not responding")
	}
	if logPath, err := upLogPath(); err == nil {
		fmt.Printf("log: %s\n", logPath)
	}
}

// xmlEscape 转义 XML 文本里的保留字符（路径里的 & 会中招）。
func xmlEscape(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace(s)
}

// stopLocalBackendForService 停掉手动启动的本地栈（守护 + serve），把后端
// 交给服务管理器独占：两边同时跑会抢端口和 center.lock，互相重拉成死循环。
// 没有在跑时全部幂等成功。身份只取自 up.pid / center.lock，不猜进程名。
func stopLocalBackendForService() {
	stopSupervisor(func(string, ...interface{}) {})
	if pid, err := lock.CurrentPID(); err == nil && pid > 0 && processAlive(pid) {
		_ = terminateProcess(pid)
		waitProcessGone(pid, upRestartGrace)
	}
}

// waitServiceBackend 等服务管理器把后端拉健康；超时只提示，不算安装失败。
func waitServiceBackend(timeout time.Duration) {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if health, ok := probeHealth(); ok {
			fmt.Printf("service: backend running (port %d, version %s)\n", health.Port, health.Version)
			return
		}
		time.Sleep(time.Second)
	}
	if logPath, err := upLogPath(); err == nil {
		fmt.Printf("service: backend not healthy yet (log: %s)\n", logPath)
	}
}
