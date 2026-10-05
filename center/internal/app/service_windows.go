//go:build windows

package app

import (
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"strings"
	"time"
	"unicode/utf16"
)

const serviceWindowsTaskName = "OpenBoss"

// 任务计划：登录触发跑 `boss up --supervise`。守护循环负责 serve 崩溃重拉
// 和日志归集（和手动 up 完全同一条路径），任务本身只保证登录后守护在跑。
func serviceTaskXML(exe, userID string) string {
	triggerUser := ""
	if userID != "" {
		triggerUser = "      <UserId>" + xmlEscape(userID) + "</UserId>\n"
	}
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>OpenBoss Center: start at logon, keep it running.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
%s    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>%s</Command>
      <Arguments>up --supervise</Arguments>
    </Exec>
  </Actions>
</Task>
`, triggerUser, xmlEscape(exe))
}

// utf16LEWithBOM：schtasks 导入 XML 时按系统编码猜不可靠，UTF-16LE + BOM
// 是它文档里要求的 Unicode 格式。
func utf16LEWithBOM(s string) []byte {
	units := utf16.Encode([]rune(s))
	buf := make([]byte, 2+len(units)*2)
	buf[0], buf[1] = 0xFF, 0xFE
	for i, u := range units {
		binary.LittleEndian.PutUint16(buf[2+i*2:], u)
	}
	return buf
}

func serviceInstalled() bool {
	return exec.Command("schtasks", "/Query", "/TN", serviceWindowsTaskName).Run() == nil
}

// serviceActive 用 PowerShell 的 State 枚举判断，避开 schtasks 本地化输出
// （中文系统上是「正在运行」而不是 Running）。
func serviceActive() bool {
	out, err := exec.Command("powershell", "-NoProfile", "-NonInteractive", "-Command",
		"(Get-ScheduledTask -TaskName '"+serviceWindowsTaskName+"').State").Output()
	if err != nil {
		return false
	}
	return strings.TrimSpace(string(out)) == "Running"
}

func serviceInstall() error {
	exe, err := serviceExecutable()
	if err != nil {
		return err
	}
	userID := ""
	if u, err := user.Current(); err == nil {
		userID = u.Username
	}
	tmp, err := os.CreateTemp("", "openboss-task-*.xml")
	if err != nil {
		return fmt.Errorf("service: create temp file: %w", err)
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(utf16LEWithBOM(serviceTaskXML(exe, userID))); err != nil {
		tmp.Close()
		return fmt.Errorf("service: write task xml: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("service: write task xml: %w", err)
	}
	// 重装前先停旧实例，IgnoreNew 会让 /Run 在旧实例还在时静默失效。
	_, _ = exec.Command("schtasks", "/End", "/TN", serviceWindowsTaskName).CombinedOutput()
	// 手动启动的本地栈让位：服务管理器从现在起是唯一后端。
	stopLocalBackendForService()
	if out, err := exec.Command("schtasks", "/Create", "/F", "/TN", serviceWindowsTaskName, "/XML", tmp.Name()).CombinedOutput(); err != nil {
		return fmt.Errorf("service: schtasks /Create: %v: %s", err, strings.TrimSpace(string(out)))
	}
	if out, err := exec.Command("schtasks", "/Run", "/TN", serviceWindowsTaskName).CombinedOutput(); err != nil {
		return fmt.Errorf("service: schtasks /Run: %v: %s", err, strings.TrimSpace(string(out)))
	}
	fmt.Println("service: installed and started (Task Scheduler, starts at logon)")
	fmt.Println("service: crash restarts are handled by the `up --supervise` daemon")
	fmt.Println("service: pause with `boss service stop`; remove with `boss service uninstall`")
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
	// 显式 start 也意味着接管：本地栈先让位，避免和服务的守护抢 up.pid。
	stopLocalBackendForService()
	if out, err := exec.Command("schtasks", "/Run", "/TN", serviceWindowsTaskName).CombinedOutput(); err != nil {
		return fmt.Errorf("service: schtasks /Run: %v: %s", err, strings.TrimSpace(string(out)))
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
	_, _ = exec.Command("schtasks", "/End", "/TN", serviceWindowsTaskName).CombinedOutput()
	// Task Scheduler 结束的是任务自身；子进程（serve）若没被带走，再按
	// up.pid / center.lock 的身份补刀，保证端口释放、本地栈能接管。
	stopLocalBackendForService()
	fmt.Println("service: paused (returns at next logon; start now: boss service start)")
	return nil
}

func serviceUninstall() error {
	if !serviceInstalled() {
		fmt.Println("service: not installed; nothing to remove")
		return nil
	}
	if out, err := exec.Command("schtasks", "/Delete", "/F", "/TN", serviceWindowsTaskName).CombinedOutput(); err != nil {
		return fmt.Errorf("service: schtasks /Delete: %v: %s", err, strings.TrimSpace(string(out)))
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
		fmt.Println("service: installed and running (Task Scheduler, starts at logon, up daemon restarts serve)")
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
