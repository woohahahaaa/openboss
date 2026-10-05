// `boss up` 的实现：把 shell 脚本（alive.sh）里那套「确保后端在跑 + 崩了
// 重拉」的守护逻辑用 Go 收口到一处，所有入口（shell 脚本、Mac 壳、Windows）
// 只需要调这一个命令，不必各自实现平台相关的后台化细节。
//
// 两种形态：
//   - `boss up`（默认）：幂等的「确保后端在跑」——读 ~/.openboss/port 握手
//     文件 + GET /api/state 判健康；不健康就 re-exec 一个 detached 的
//     `boss up --supervise`，然后等待健康（最多 60s），本进程只做等待。
//   - `boss up --supervise`（内部 flag，由上面 re-exec 出来）：长期驻留的
//     守护循环，把 `boss serve` 的 stdout/stderr（连 panic 一起）重定向进
//     ~/.openboss/log/center.log，退出就 1s 后重拉。
package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/lock"
	"github.com/woohahahaaa/wogo/center/internal/port"
	"github.com/woohahahaaa/wogo/center/internal/runtimeenv"
	"github.com/woohahahaaa/wogo/center/internal/statepath"
)

const (
	// upWaitTimeout 是 `boss up` 等待后端健康的上限，与 alive.sh 的启动
	// 等待（60×1s）对齐。
	upWaitTimeout = 60 * time.Second
	// upProbeInterval 是等待期间的健康探测节奏。
	upProbeInterval = time.Second
	// upRestartGrace 是版本错位重启时旧 serve 退出、释放端口的宽限时间；
	// 超过就交给守护循环的下一次重拉去撞端口，不再干等。
	upRestartGrace = 10 * time.Second
	// upLogRelPath 是后端日志相对 ~/.openboss 的路径。
	upLogRelPath = "log/center.log"
	// upPIDFile 是守护进程 pidfile（相对 ~/.openboss）。
	upPIDFile = "up.pid"
)

// runUp 是 up 子命令的入口。supervise 为真时进入长期守护循环（内部 re-exec
// 专用）；否则执行一次「确保后端在跑」。
func runUp(dev, supervise bool, logf func(string, ...interface{})) error {
	if supervise {
		return runSupervise(dev, logf)
	}
	return ensureBackendUp(dev, logf)
}

// stripSuperviseFlag 移出内部 --supervise 开关（两种拼写都认），让共享的
// flag 解析器看不到它，这样它不会出现在任何帮助文本里。
func stripSuperviseFlag(args []string) ([]string, bool) {
	var kept []string
	found := false
	for _, arg := range args {
		if arg == "--supervise" || arg == "-supervise" {
			found = true
			continue
		}
		kept = append(kept, arg)
	}
	return kept, found
}

// backendState 是 boss up 需要的 /api/state 子集；老版本响应没有 version
// 字段时 Version 为空（needsRestart 会把这种情况当版本错位处理）。
type backendState struct {
	Port    int
	Version string
}

// ensureBackendUp 是幂等主体：健康且版本一致 → 直接成功；版本错位 → 先优雅
// 终止旧 serve；缺守护 → 拉一个 detached 守护；最后等待「健康且版本一致」。
func ensureBackendUp(dev bool, logf func(string, ...interface{})) error {
	if health, ok := probeHealth(); ok {
		if !needsRestart(health.Version, Version) {
			fmt.Printf("boss up: backend already running (port %d, version %s)\n", health.Port, health.Version)
			return nil
		}
		fmt.Printf("boss up: backend version %q does not match %s; restarting\n", health.Version, Version)
		if err := restartStaleBackend(logf); err != nil {
			return err
		}
	}
	if serviceActive() {
		// 后端归系统服务管（launchd/systemd/任务计划）：让它拉起，绝不再起
		// 本地守护，否则两边会抢端口和 center.lock。
		fmt.Println("boss up: backend is managed by the autostart service; asking it to start")
		if err := serviceStart(true); err != nil {
			logf("up: autostart service start failed: %v", err)
		}
	} else {
		if serviceInstalled() {
			logf("up: autostart service is paused; using the local supervisor (service returns at next login)")
		}
		if !supervisorAlive(logf) {
			if err := spawnSupervisor(dev); err != nil {
				return err
			}
		}
	}
	deadline := time.Now().Add(upWaitTimeout)
	for {
		if health, ok := probeHealth(); ok && !needsRestart(health.Version, Version) {
			logPath, _ := upLogPath()
			fmt.Printf("boss up: backend ready (port %d, version %s, log: %s)\n", health.Port, health.Version, logPath)
			return nil
		}
		if time.Now().After(deadline) {
			logPath, _ := upLogPath()
			return fmt.Errorf("up: backend not ready after %s (log: %s)", upWaitTimeout, logPath)
		}
		time.Sleep(upProbeInterval)
	}
}

// probeHealth 读握手端口并探测 /api/state。ok 沿用 appwindow.go 的健康契
// 约（HTTP 状态 < 500），即使页面接口报业务错也说明 serve 进程活着。
func probeHealth() (backendState, bool) {
	path, err := port.DefaultPath()
	if err != nil {
		return backendState{}, false
	}
	p, err := port.Read(path)
	if err != nil {
		return backendState{}, false
	}
	version, ok := probeBackend(strconv.Itoa(p))
	if !ok {
		return backendState{}, false
	}
	return backendState{Port: p, Version: version}, true
}

// probeBackend GET /api/state，返回 version 与健康判定。与 appwindow.go 的
// backendReady 共用这一份实现，避免两处健康语义漂移。
func probeBackend(portStr string) (string, bool) {
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get(fmt.Sprintf("http://127.0.0.1:%s/api/state", portStr))
	if err != nil {
		return "", false
	}
	defer resp.Body.Close()
	return readStateVersion(resp.Body), resp.StatusCode < 500
}

// readStateVersion 从 /api/state 报文体里取出 version。整份快照可能很大，
// 而 version 在 map 编码里排在最后：json.Decoder 会跳过其余字段流式解码，
// 既不占内存，也不会因读取上限把 version 截掉（截掉会被误判成版本错位，
// 触发无休止重启）。
func readStateVersion(r io.Reader) string {
	var state struct {
		Version string `json:"version"`
	}
	if err := json.NewDecoder(r).Decode(&state); err != nil {
		return ""
	}
	return state.Version
}

// needsRestart 判断运行中后端是否与当前二进制版本错位。空版本意味着响应
// 没有 version 字段——那是老构建，正是这个命令要修的场景，所以也算错位。
func needsRestart(running, want string) bool {
	return running != want
}

// restartStaleBackend 终止版本错位的旧后端。身份只从 center.lock 读，绝不
// 用 pgrep/进程名去猜（那会误杀别的进程）；锁里没有可用的活 PID 就明确报
// 错，交给用户处理。
func restartStaleBackend(logf func(string, ...interface{})) error {
	running, err := lock.IsRunning()
	if err != nil {
		return fmt.Errorf("up: inspect center lock: %w", err)
	}
	pid, err := lock.CurrentPID()
	if err != nil {
		return fmt.Errorf("up: read center lock pid: %w", err)
	}
	if !running || pid <= 0 {
		return errors.New("up: a backend of another version is serving but no live center.lock identifies it; stop it manually and run `boss up` again")
	}
	// 先停守护再停 serve，避免守护在途中把同一个旧版本又拉起来。
	if !stopSupervisor(logf) {
		return errors.New("up: cannot stop the running supervisor before restart")
	}
	if err := terminateProcess(pid); err != nil {
		return fmt.Errorf("up: terminate stale backend pid %d: %w", pid, err)
	}
	// 等旧 serve 真正退场（释放端口与中心锁），再交给守护循环重拉。
	waitProcessGone(pid, upRestartGrace)
	logf("up: terminated stale backend pid=%d", pid)
	return nil
}

// waitProcessGone 轮询等待 pid 消失，超时即放弃（进程管理不保证）。timeout
// 传 0 时只检查一次，不睡眠。
func waitProcessGone(pid int, timeout time.Duration) {
	deadline := time.Now().Add(timeout)
	for processAlive(pid) && time.Now().Before(deadline) {
		time.Sleep(100 * time.Millisecond)
	}
}

// spawnSupervisor re-exec 本二进制为 detached 的 `boss up --supervise`。
// 后台化只在这里发生一次，调用方（shell / Swift / Windows 壳）不需要懂
// 平台差异——那部分在 applyDetach 的平台文件里。
func spawnSupervisor(dev bool) error {
	exe, err := os.Executable()
	if err != nil {
		return fmt.Errorf("up: locate executable: %w", err)
	}
	args := []string{"up", "--supervise"}
	if dev {
		args = append(args, "--dev")
	}
	cmd := exec.Command(exe, args...)
	cmd.Env = os.Environ()
	applyDetach(cmd)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("up: start supervisor %s: %w", exe, err)
	}
	// 不 Wait：守护必须比本次调用活得久。Release 只清本地句柄。
	_ = cmd.Process.Release()
	return nil
}

// runSupervise 是长期驻留的守护循环（对齐旧的 sh 守护循环：while :; do
// serve; done）。serve 的 stdout/stderr 直接指向日志文件句柄，
// 连 Go panic 也进日志；不用 logger 代写，管道缓冲与 panic 丢失问题都不存在。
func runSupervise(dev bool, logf func(string, ...interface{})) error {
	// GUI 启动（launchd/Finder）给的是极简 PATH，serve 里所有 LookPath 探
	// 测都指望这里先修好。
	runtimeenv.EnsurePath()
	logPath, err := upLogPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		return fmt.Errorf("up: create log dir for %q: %w", logPath, err)
	}
	logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return fmt.Errorf("up: open log %q: %w", logPath, err)
	}
	defer logFile.Close()

	// 防重复守护：已有活守护就直接让位，不再起第二个循环。
	pidPath, err := supervisorPIDPath()
	if err != nil {
		return err
	}
	claimed, err := claimSupervisor(pidPath)
	if err != nil {
		return err
	}
	if !claimed {
		logf("up: supervisor already running (pidfile %s); exiting", pidPath)
		return nil
	}

	exe, err := os.Executable()
	if err != nil {
		return fmt.Errorf("up: locate executable: %w", err)
	}
	serveArgs := []string{"serve"}
	if dev {
		serveArgs = append(serveArgs, "--dev")
	}
	logLine := func(format string, args ...interface{}) {
		fmt.Fprintf(logFile, "%s  [supervisor] %s\n", time.Now().Format("2006-01-02 15:04:05"), fmt.Sprintf(format, args...))
	}
	logLine("supervising %s %s (supervisor pid=%d)", exe, strings.Join(serveArgs, " "), os.Getpid())
	for {
		cmd := exec.Command(exe, serveArgs...)
		cmd.Env = os.Environ()
		cmd.Stdout = logFile
		cmd.Stderr = logFile
		runErr := cmd.Run()
		logLine("serve exited: %v; restarting in 1s", runErr)
		time.Sleep(time.Second)
	}
}

// claimSupervisor 用 O_EXCL 抢下 pidfile 并写入自己的 PID；已有活进程持有时
// 返回 false（去重）。死进程留下的 stale pidfile 会被替换。
func claimSupervisor(path string) (bool, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return false, fmt.Errorf("up: create state dir for %q: %w", path, err)
	}
	for attempt := 0; attempt < 2; attempt++ {
		f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if err == nil {
			_, writeErr := fmt.Fprintf(f, "%d\n", os.Getpid())
			closeErr := f.Close()
			if writeErr != nil || closeErr != nil {
				_ = os.Remove(path)
				if writeErr == nil {
					writeErr = closeErr
				}
				return false, fmt.Errorf("up: write pidfile %q: %w", path, writeErr)
			}
			return true, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return false, fmt.Errorf("up: create pidfile %q: %w", path, err)
		}
		// 已存在：活着就让位；死了（或读不出）就清掉重抢一次。
		if owner, readErr := readPIDFile(path); readErr == nil && owner > 0 && processAlive(owner) {
			return false, nil
		}
		if rmErr := os.Remove(path); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			return false, fmt.Errorf("up: remove stale pidfile %q: %w", path, rmErr)
		}
	}
	return false, fmt.Errorf("up: cannot claim pidfile %q (another supervisor is racing)", path)
}

// supervisorAlive 报告 pidfile 里是否有活守护；stale 记录顺手清掉。
func supervisorAlive(logf func(string, ...interface{})) bool {
	path, err := supervisorPIDPath()
	if err != nil {
		return false
	}
	pid, err := readPIDFile(path)
	if err != nil || pid <= 0 {
		return false
	}
	if processAlive(pid) {
		return true
	}
	logf("up: removing stale supervisor pidfile %s (pid %d dead)", path, pid)
	_ = os.Remove(path)
	return false
}

// stopSupervisor 终止 pidfile 记录的守护进程；返回「已经没有守护在跑」也
// 算成功（幂等）。
func stopSupervisor(logf func(string, ...interface{})) bool {
	path, err := supervisorPIDPath()
	if err != nil {
		return false
	}
	pid, err := readPIDFile(path)
	if err != nil || pid <= 0 || !processAlive(pid) {
		return true
	}
	if err := terminateProcess(pid); err != nil {
		logf("up: terminate supervisor pid %d: %v", pid, err)
		return false
	}
	waitProcessGone(pid, upRestartGrace)
	_ = os.Remove(path)
	return true
}

// readPIDFile 解析 pidfile。调用方用 processAlive 判定「活/死」。
func readPIDFile(path string) (int, error) {
	raw, err := os.ReadFile(path) // #nosec G304 -- path 来自状态目录，不是外部输入
	if err != nil {
		return 0, err
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil {
		return 0, fmt.Errorf("up: parse pidfile %q: %w", path, err)
	}
	return pid, nil
}

// upLogPath 返回 ~/.openboss/log/center.log。
func upLogPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("up: locate home dir: %w", err)
	}
	return statepath.Path(home, filepath.FromSlash(upLogRelPath)), nil
}

// supervisorPIDPath 返回 ~/.openboss/up.pid。
func supervisorPIDPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("up: locate home dir: %w", err)
	}
	return statepath.Path(home, upPIDFile), nil
}
