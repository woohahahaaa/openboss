//go:build darwin

package app

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// launchd 用户级 LaunchAgent：RunAtLoad 让它在登录时自动启动，KeepAlive
// 让它在崩溃后自动重拉。不碰 /Library/LaunchDaemons：那需要 root，个人
// 工具没必要时时刻刻以系统身份常驻。
const serviceDarwinLabel = "com.openboss.wogo"

func servicePlistPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("service: locate home dir: %w", err)
	}
	return filepath.Join(home, "Library", "LaunchAgents", serviceDarwinLabel+".plist"), nil
}

func serviceDomain() string {
	return fmt.Sprintf("gui/%d", os.Getuid())
}

func serviceTarget() string {
	return serviceDomain() + "/" + serviceDarwinLabel
}

// servicePlistContents 是 LaunchAgent 的内容。独立成纯函数方便测试。
func servicePlistContents(exe, logPath string) string {
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>%s</string>
	<key>ProgramArguments</key>
	<array>
		<string>%s</string>
		<string>serve</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ProcessType</key>
	<string>Background</string>
	<key>StandardOutPath</key>
	<string>%s</string>
	<key>StandardErrorPath</key>
	<string>%s</string>
</dict>
</plist>
`, serviceDarwinLabel, xmlEscape(exe), xmlEscape(logPath), xmlEscape(logPath))
}

func serviceInstalled() bool {
	path, err := servicePlistPath()
	if err != nil {
		return false
	}
	_, err = os.Stat(path)
	return err == nil
}

// serviceActive 报告 LaunchAgent 是否已加载（loaded）。加载但暂时没跑
// （KeepAlive 冷却或刚崩）也算 active：up 需要做的是 kickstart，而不是
// 另起一个本地守护。
func serviceActive() bool {
	return exec.Command("launchctl", "print", serviceTarget()).Run() == nil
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
	path, err := servicePlistPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("service: create LaunchAgents dir: %w", err)
	}
	// launchd 只创建日志文件、不创建父目录：父目录不存在时任务会拉到一半
	// 失败（打不开 StandardOutPath）。首次安装在启动前把目录备好。
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		return fmt.Errorf("service: create log dir: %w", err)
	}
	if err := os.WriteFile(path, []byte(servicePlistContents(exe, logPath)), 0o644); err != nil {
		return fmt.Errorf("service: write plist: %w", err)
	}
	// 旧实例先卸载，保证加载的是刚写入的配置；没有在跑时 bootout 会报错，忽略。
	_ = exec.Command("launchctl", "bootout", serviceTarget()).Run()
	// 手动启动的本地栈让位：服务管理器从现在起是唯一后端。
	stopLocalBackendForService()
	if out, err := exec.Command("launchctl", "bootstrap", serviceDomain(), path).CombinedOutput(); err != nil {
		return fmt.Errorf("service: launchctl bootstrap: %v: %s", err, strings.TrimSpace(string(out)))
	}
	fmt.Println("service: installed and started")
	fmt.Printf("service: plist %s\n", path)
	fmt.Println("service: starts at login and restarts on crash (launchd KeepAlive)")
	fmt.Println("service: pause with `boss service stop`; remove with `boss service uninstall`")
	waitServiceBackend(30 * time.Second)
	return nil
}

func serviceStart(quiet bool) error {
	path, err := servicePlistPath()
	if err != nil {
		return err
	}
	if _, err := os.Stat(path); err != nil {
		return errors.New("service: not installed (run `boss service install` first)")
	}
	if !serviceActive() {
		// 显式 start 也意味着接管：本地栈先让位，避免和 launchd 拉起的
		// serve 抢端口与 center.lock。
		stopLocalBackendForService()
		if out, err := exec.Command("launchctl", "bootstrap", serviceDomain(), path).CombinedOutput(); err != nil {
			return fmt.Errorf("service: launchctl bootstrap: %v: %s", err, strings.TrimSpace(string(out)))
		}
		if !quiet {
			fmt.Println("service: started")
		}
		waitServiceBackend(30 * time.Second)
		return nil
	}
	// 已加载：kickstart 让被 KeepAlive 节流或停住的实例立刻跑起来。
	_ = exec.Command("launchctl", "kickstart", serviceTarget()).Run()
	if !quiet {
		fmt.Println("service: running")
	}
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
	if out, err := exec.Command("launchctl", "bootout", serviceTarget()).CombinedOutput(); err != nil {
		return fmt.Errorf("service: launchctl bootout: %v: %s", err, strings.TrimSpace(string(out)))
	}
	fmt.Println("service: paused (returns at next login; start now: boss service start)")
	return nil
}

func serviceUninstall() error {
	path, err := servicePlistPath()
	if err != nil {
		return err
	}
	if _, err := os.Stat(path); err != nil {
		fmt.Println("service: not installed; nothing to remove")
		return nil
	}
	_ = exec.Command("launchctl", "bootout", serviceTarget()).Run()
	if err := os.Remove(path); err != nil {
		return fmt.Errorf("service: remove plist: %w", err)
	}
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
		fmt.Println("service: installed and loaded (launchd, starts at login, restarts on crash)")
	default:
		fmt.Println("service: installed but not loaded (start now: boss service start)")
		code = serviceExitInstalledPaused
	}
	printServiceBackend()
	if code != 0 {
		return serviceStatusExit{code}
	}
	return nil
}
