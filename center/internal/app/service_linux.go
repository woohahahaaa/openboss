//go:build linux

package app

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const serviceLinuxUnitName = "openboss.service"

func serviceUnitPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("service: locate home dir: %w", err)
	}
	return filepath.Join(home, ".config", "systemd", "user", serviceLinuxUnitName), nil
}

// serviceUnitContents 是 systemd user unit：Restart=always 负责崩溃重拉，
// enable 让它在用户管理器启动时自动运行（登录；开了 linger 则是开机）。
func serviceUnitContents(exe, logPath string) string {
	return fmt.Sprintf(`[Unit]
Description=OpenBoss Center (autostart at login, restart on crash)

[Service]
ExecStart=%s serve
Restart=always
RestartSec=1
StandardOutput=append:%s
StandardError=append:%s

[Install]
WantedBy=default.target
`, systemdExec(exe), logPath, logPath)
}

// systemdExec 给带空格等特殊字符的路径加引号（systemd 的 exec 语法）。
func systemdExec(exe string) string {
	if strings.ContainsAny(exe, " \t\"'\\") {
		return strconv.Quote(exe)
	}
	return exe
}

func systemctlUser(args ...string) (string, error) {
	full := append([]string{"--user"}, args...)
	out, err := exec.Command("systemctl", full...).CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func serviceInstalled() bool {
	path, err := serviceUnitPath()
	if err != nil {
		return false
	}
	_, err = os.Stat(path)
	return err == nil
}

func serviceActive() bool {
	out, err := systemctlUser("is-active", serviceLinuxUnitName)
	if err != nil {
		return false
	}
	switch out {
	case "active", "activating", "reloading":
		return true
	}
	return false
}

// lingerEnabled 报告当前用户的 systemd linger 是否已开（没有 loginctl 或
// 查询失败时按未开处理，只影响提示文案）。
func lingerEnabled() bool {
	user := os.Getenv("USER")
	if user == "" {
		return false
	}
	out, err := exec.Command("loginctl", "show-user", user, "--property=Linger", "--value").Output()
	if err != nil {
		return false
	}
	return strings.TrimSpace(string(out)) == "yes"
}

func serviceInstall() error {
	exe, err := serviceExecutable()
	if err != nil {
		return err
	}
	logPath, err := upLogPath()
	if err != nil {
		return err
	}
	path, err := serviceUnitPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("service: create systemd user dir: %w", err)
	}
	// systemd 的 append: 只创建文件、不创建父目录：父目录不存在时单元会启
	// 动失败。首次安装在启动前把日志目录备好。
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		return fmt.Errorf("service: create log dir: %w", err)
	}
	if err := os.WriteFile(path, []byte(serviceUnitContents(exe, logPath)), 0o644); err != nil {
		return fmt.Errorf("service: write unit: %w", err)
	}
	// reload 让 systemd 看到新单元；enable 注册自启；本地栈让位后 restart，
	// 保证跑的是刚写入的配置，也避免两个后端抢端口与 center.lock。
	if out, err := systemctlUser("daemon-reload"); err != nil {
		return fmt.Errorf("service: systemctl daemon-reload: %v: %s", err, out)
	}
	if out, err := systemctlUser("enable", serviceLinuxUnitName); err != nil {
		return fmt.Errorf("service: systemctl enable: %v: %s", err, out)
	}
	// 重装时旧服务实例可能还在跑：先让 systemd 停掉它（Restart=always 会在
	// 我们手动 kill 后立刻把它拉回来，绕开这个竞态），再清手动栈，最后
	// restart 用新单元拉起。
	_, _ = systemctlUser("stop", serviceLinuxUnitName)
	stopLocalBackendForService()
	if out, err := systemctlUser("restart", serviceLinuxUnitName); err != nil {
		return fmt.Errorf("service: systemctl restart: %v: %s", err, out)
	}
	fmt.Printf("service: installed and started (unit: %s)\n", path)
	fmt.Println("service: starts at login and restarts on crash (Restart=always)")
	if !lingerEnabled() {
		if user := os.Getenv("USER"); user != "" {
			fmt.Printf("service: note: to keep it running without a login: sudo loginctl enable-linger %s\n", user)
		}
	}
	waitServiceBackend(30 * time.Second)
	return nil
}

func serviceStart(quiet bool) error {
	if !serviceInstalled() {
		return errors.New("service: not installed (run `boss service install` first)")
	}
	if serviceActive() {
		if !quiet {
			fmt.Println("service: already running")
		}
		return nil
	}
	// 显式 start 也意味着接管：本地栈先让位，避免和服务的 serve 抢端口
	// 与 center.lock。
	stopLocalBackendForService()
	if out, err := systemctlUser("start", serviceLinuxUnitName); err != nil {
		return fmt.Errorf("service: systemctl start: %v: %s", err, out)
	}
	if !quiet {
		fmt.Println("service: started")
	}
	waitServiceBackend(30 * time.Second)
	return nil
}

func serviceStop(quiet bool) error {
	if !serviceInstalled() {
		if !quiet {
			fmt.Println("service: not installed; nothing to stop")
		}
		return nil
	}
	if !serviceActive() {
		if !quiet {
			fmt.Println("service: installed but not running; nothing to stop")
		}
		return nil
	}
	if out, err := systemctlUser("stop", serviceLinuxUnitName); err != nil {
		return fmt.Errorf("service: systemctl stop: %v: %s", err, out)
	}
	fmt.Println("service: paused (returns at next login/boot; start now: boss service start)")
	return nil
}

func serviceUninstall() error {
	path, err := serviceUnitPath()
	if err != nil {
		return err
	}
	if _, err := os.Stat(path); err != nil {
		fmt.Println("service: not installed; nothing to remove")
		return nil
	}
	// disable --now 在未运行时也算成功；失败不致命，删除单元文件才是关键。
	_, _ = systemctlUser("disable", "--now", serviceLinuxUnitName)
	if err := os.Remove(path); err != nil {
		return fmt.Errorf("service: remove unit: %w", err)
	}
	_, _ = systemctlUser("daemon-reload")
	fmt.Println("service: uninstalled (autostart removed)")
	return nil
}

func serviceStatus() error {
	code := 0
	switch {
	case !serviceInstalled():
		fmt.Println("service: not installed (install: boss service install)")
		code = serviceExitNotInstalled
	case serviceActive():
		fmt.Println("service: installed and running (systemd --user, starts at login, Restart=always)")
	default:
		fmt.Println("service: installed but not running (start now: boss service start)")
		code = serviceExitInstalledPaused
	}
	printServiceBackend()
	if code != 0 {
		return serviceStatusExit{code}
	}
	return nil
}
