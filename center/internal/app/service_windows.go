//go:build windows

package app

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf16"
)

const serviceWindowsTaskName = "OpenBoss"

// 任务计划：登录触发 wscript 跑隐藏启动器（OpenBoss.vbs），由它用窗口样式 0
// 拉起 `boss up --supervise`——控制台程序直接当任务跑会在登录时弹一个命令行
// 窗口，包一层 wscript 就完全隐藏，和 mac 的 launchd 观感一致。守护循环负责
// serve 崩溃重拉和日志归集（和手动 up 完全同一条路径）。
//
// 兜底：360 等安全软件的主动防御会拒绝注册 action 指向未签名 exe 的计划任务
// （schtasks /Create 报「未指定的错误」）。这种情况下改用启动文件夹里同一个
// 隐藏启动器——触发时机和进程行为完全一致，只是不再经过任务计划。
func serviceTaskXML(launcher, userID string) string {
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
      <Command>wscript.exe</Command>
      <Arguments>"%s"</Arguments>
    </Exec>
  </Actions>
</Task>
`, triggerUser, xmlEscape(launcher))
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

// 启动文件夹兜底：%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\
// OpenBoss.vbs。用 .vbs（wscript 隐藏窗口）而不是直接放 exe/快捷方式：控制台
// 程序直接从启动项启动会弹黑窗口，wscript 的 Run(..., 0, ...) 不会。
const startupLauncherName = "OpenBoss.vbs"

// taskLauncherName 是任务计划用的隐藏启动器文件名（放在 exe 同目录）。
const taskLauncherName = "OpenBoss.vbs"

func taskLauncherPath(exe string) string {
	return filepath.Join(filepath.Dir(exe), taskLauncherName)
}

func startupLauncherPath() (string, error) {
	cfg, err := os.UserConfigDir() // Windows 上即 %APPDATA%
	if err != nil {
		return "", fmt.Errorf("service: locate appdata dir: %w", err)
	}
	return filepath.Join(cfg, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", startupLauncherName), nil
}

func startupInstalled() bool {
	path, err := startupLauncherPath()
	if err != nil {
		return false
	}
	_, err = os.Stat(path)
	return err == nil
}

// startupLauncherScript 生成隐藏启动器内容。VBS 字符串里引号写两遍转义，
// 窗口样式 0 = 隐藏；写文件时用 UTF-16LE + BOM，中文用户名路径不会乱码。
func startupLauncherScript(exe string) string {
	return "CreateObject(\"WScript.Shell\").Run \"\"\"" + exe + "\"\" up --supervise\", 0, False\r\n"
}

// writeSuperviseLauncher 写「隐藏启动器」：wscript 以窗口样式 0 拉起
// `openboss.exe up --supervise`，登录时不弹控制台窗口。直接写被安全软件拦
// （Access is denied）时借 PowerShell 落盘：临时文件传内容 + Set-Content。
func writeSuperviseLauncher(path, exe string) error {
	script := utf16LEWithBOM(startupLauncherScript(exe))
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("create launcher dir: %w", err)
	}
	if err := os.WriteFile(path, script, 0o644); err == nil {
		return nil
	}
	tmpDir, err := os.MkdirTemp("", "openboss-launcher-*")
	if err != nil {
		return fmt.Errorf("create temp launcher dir: %w", err)
	}
	defer os.RemoveAll(tmpDir)
	tmpPath := filepath.Join(tmpDir, filepath.Base(path))
	if err := os.WriteFile(tmpPath, script, 0o644); err != nil {
		return fmt.Errorf("write temp launcher: %w", err)
	}
	writeCmd := "$c = Get-Content -LiteralPath " + psSingleQuote(tmpPath) + " -Raw; " +
		"Set-Content -LiteralPath " + psSingleQuote(path) + " -Value $c -Encoding Unicode -NoNewline"
	if out, err := runPowerShell(writeCmd); err != nil {
		return fmt.Errorf("write launcher %q: %v: %s", path, err, out)
	}
	if _, err := os.Stat(path); err != nil {
		return fmt.Errorf("write launcher %q: powershell write did not produce the file", path)
	}
	return nil
}

func installStartupLauncher(exe string) error {
	path, err := startupLauncherPath()
	if err != nil {
		return err
	}
	return writeSuperviseLauncher(path, exe)
}

// runPowerShell 跑一段 PowerShell 并带超时：安全软件的拦截可能让脚本宿主
// 卡在不可见的确认框上，绝不能让安装流程挂死。
func runPowerShell(script string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "powershell", "-NoProfile", "-NonInteractive", "-Command", script).CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func removeStartupLauncher() {
	path, err := startupLauncherPath()
	if err != nil {
		return
	}
	if err := os.Remove(path); err == nil || errors.Is(err, os.ErrNotExist) {
		return
	}
	// 写要借道 PowerShell，删同理（同一层拦截）。
	_, _ = runPowerShell("Remove-Item -LiteralPath " + psSingleQuote(path) + " -Force -ErrorAction SilentlyContinue")
}

// psSingleQuote 把字符串包成 PowerShell 的单引号字面量（内部单引号写两遍）。
func psSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

// taskInstalled 只看计划任务这一条路；serviceInstalled / serviceActive 把
// 启动文件夹兜底也算上（见各自定义）。
func taskInstalled() bool {
	return exec.Command("schtasks", "/Query", "/TN", serviceWindowsTaskName).Run() == nil
}

// serviceInstalled：计划任务或启动文件夹装上任一即算已安装。
func serviceInstalled() bool {
	return taskInstalled() || startupInstalled()
}

// serviceActive 以守护/后端是否活着为准：任务跑的是 wscript 启动器，拉起
// 守护后它立刻退出、任务状态回到 Ready，不能拿任务状态当“在跑”。
func serviceActive() bool {
	if !taskInstalled() && !startupInstalled() {
		return false
	}
	if supervisorAlive(func(string, ...interface{}) {}) {
		return true
	}
	_, ok := probeHealth()
	return ok
}

// installTask 先写隐藏启动器（exe 同目录的 OpenBoss.vbs），再写任务 XML 并
// 注册、启动。错误信息保留 schtasks 原文（本地化输出在调用处展示），方便
// 对照安全软件拦截的场景。
func installTask(exe, userID string) error {
	launcher := taskLauncherPath(exe)
	if err := writeSuperviseLauncher(launcher, exe); err != nil {
		return fmt.Errorf("write launcher: %w", err)
	}
	tmp, err := os.CreateTemp("", "openboss-task-*.xml")
	if err != nil {
		return fmt.Errorf("create temp file: %w", err)
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(utf16LEWithBOM(serviceTaskXML(launcher, userID))); err != nil {
		tmp.Close()
		return fmt.Errorf("write task xml: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("write task xml: %w", err)
	}
	if out, err := exec.Command("schtasks", "/Create", "/F", "/TN", serviceWindowsTaskName, "/XML", tmp.Name()).CombinedOutput(); err != nil {
		return fmt.Errorf("schtasks /Create: %v: %s", err, strings.TrimSpace(string(out)))
	}
	if out, err := exec.Command("schtasks", "/Run", "/TN", serviceWindowsTaskName).CombinedOutput(); err != nil {
		return fmt.Errorf("schtasks /Run: %v: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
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
	// 重装前先停旧实例，IgnoreNew 会让 /Run 在旧实例还在时静默失效。
	_, _ = exec.Command("schtasks", "/End", "/TN", serviceWindowsTaskName).CombinedOutput()
	// 手动启动的本地栈让位：服务管理器从现在起是唯一后端。
	stopLocalBackendForService()

	if taskErr := installTask(exe, userID); taskErr == nil {
		// 计划任务注册成功：清掉上一版可能留下的启动文件夹兜底，避免双份。
		removeStartupLauncher()
		fmt.Println("service: installed and started (Task Scheduler, starts at logon)")
		fmt.Println("service: crash restarts are handled by the `up --supervise` daemon")
		fmt.Println("service: pause with `boss service stop`; remove with `boss service uninstall`")
		waitServiceBackend(30 * time.Second)
		return nil
	} else {
		// 典型原因：360 等安全软件拒绝指向未签名 exe 的计划任务。退到启动
		// 文件夹：登录时由资源管理器拉起同一个隐藏守护，行为一致。
		if startupErr := installStartupLauncher(exe); startupErr != nil {
			return fmt.Errorf("service: task install failed (%v); startup fallback failed: %w", taskErr, startupErr)
		}
		_ = os.Remove(taskLauncherPath(exe)) // 任务没用上，清掉 exe 旁的启动器
		fmt.Printf("service: task scheduler rejected the task (%v)\n", taskErr)
		fmt.Println("service: installed and started (Startup folder fallback, starts at logon)")
		fmt.Println("service: pause with `boss service stop`; remove with `boss service uninstall`")
		if !supervisorAlive(func(string, ...interface{}) {}) {
			if err := spawnSupervisor(false); err != nil {
				return err
			}
		}
		waitServiceBackend(30 * time.Second)
		return nil
	}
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
	if taskInstalled() {
		if out, err := exec.Command("schtasks", "/Run", "/TN", serviceWindowsTaskName).CombinedOutput(); err != nil {
			return fmt.Errorf("service: schtasks /Run: %v: %s", err, strings.TrimSpace(string(out)))
		}
	} else if err := spawnSupervisor(false); err != nil {
		// 启动文件夹兜底：没有任务可 /Run，直接拉起同一个隐藏守护。
		return err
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
	// Task Scheduler 结束的是任务自身；子进程（serve）若没被带走，再按
	// up.pid / center.lock 的身份补刀，保证端口释放、本地栈能接管。
	// 启动文件夹兜底模式没有任务可结束，same 补刀逻辑照跑。
	if taskInstalled() {
		_, _ = exec.Command("schtasks", "/End", "/TN", serviceWindowsTaskName).CombinedOutput()
	}
	stopLocalBackendForService()
	fmt.Println("service: paused (returns at next logon; start now: boss service start)")
	return nil
}

func serviceUninstall() error {
	if !serviceInstalled() {
		fmt.Println("service: not installed; nothing to remove")
		return nil
	}
	if taskInstalled() {
		if out, err := exec.Command("schtasks", "/Delete", "/F", "/TN", serviceWindowsTaskName).CombinedOutput(); err != nil {
			return fmt.Errorf("service: schtasks /Delete: %v: %s", err, strings.TrimSpace(string(out)))
		}
	}
	removeStartupLauncher()
	if exe, err := serviceExecutable(); err == nil {
		_ = os.Remove(taskLauncherPath(exe))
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
		if taskInstalled() {
			fmt.Println("service: installed and running (Task Scheduler, starts at logon, up daemon restarts serve)")
		} else {
			fmt.Println("service: installed and running (Startup folder fallback, starts at logon, up daemon restarts serve)")
		}
	default:
		if taskInstalled() {
			fmt.Println("service: installed but not running (start now: boss service start)")
		} else {
			fmt.Println("service: installed but not running (starts at next logon; start now: boss service start)")
		}
		code = serviceExitInstalledPaused
	}
	printServiceBackend()
	if code != 0 {
		return serviceStatusExit{code}
	}
	return nil
}
