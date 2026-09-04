// Package backend manages the lifecycle of the embedded `boss serve`
// subprocess. It extracts the platform-specific binary from an
// //go:embed blob, writes it to a per-user directory, and spawns it.
//
// Single-instance policy: the center uses a fixed configured port and a
// lock file. When the port is already taken this package distinguishes
// two cases and recovers accordingly:
//
//   - occupied by an old OpenBoss backend (a boss process): kick it out
//     automatically at startup, and expose KickOld for the first-screen
//     "结束旧进程" button to retry. A parent OpenBoss app process is
//     terminated first so its supervisor loop cannot respawn the boss
//     and steal the port back.
//   - occupied by any other process: report the occupier's name so the
//     UI can explain "端口被 xxx 占用" instead of a bare failure.
package backend

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/woohahahaaa/wogo/wails/internal/eyeembed"
)

const (
	// portFile is the handshake file Center writes on startup.
	portFile = ".openboss/port"
	// startupTimeout bounds how long we wait for the port to appear.
	startupTimeout = 30 * time.Second
	// maxErrLines caps how much of the backend output we keep for the
	// first-screen error message.
	maxErrLines = 40
	// kickGrace is how long a kicked process may take to exit before we
	// escalate to SIGKILL.
	kickGrace = 4 * time.Second
)

// ErrAlreadyRunning reports that a center is already up and the app
// must not start a second one.
var ErrAlreadyRunning = errors.New("center already running")

// PortBusy describes a non-OpenBoss occupier of the fixed port.
type PortBusy struct {
	PID     int
	Name    string
	Command string
}

func (b *PortBusy) Error() string {
	return fmt.Sprintf("port occupied by %s (pid %d)", b.Name, b.PID)
}

// OccupyKind tells the UI which recovery path applies to a busy port.
type OccupyKind string

const (
	OccupyNone    OccupyKind = ""        // port free
	OccupyBoss    OccupyKind = "boss"    // old OpenBoss backend → offer "结束旧进程"
	OccupyForeign OccupyKind = "foreign" // other process → show its name
)

// FaultSnapshot is the structured state shown on the first-screen error
// page: the startup message plus, when the port was busy, who holds it.
type FaultSnapshot struct {
	Message  string     `json:"message"`
	Kind     OccupyKind `json:"kind"`
	Occupier *Occupier  `json:"occupier,omitempty"`
}

// Occupier describes whatever currently holds the fixed port.
type Occupier struct {
	PID     int    `json:"pid"`
	Name    string `json:"name"`
	Command string `json:"command"`
	// IsBoss is true when the occupier looks like an OpenBoss center
	// backend (command line contains "boss serve" or a boss binary).
	IsBoss bool `json:"isBoss"`
	// AppPID is the parent process id when the boss was spawned by an
	// OpenBoss desktop app (Wogo/OpenBoss/…). Killing it first prevents
	// its supervisor loop from respawning the boss.
	AppPID int `json:"appPid,omitempty"`
}

// Manager owns the spawned subprocess.
type Manager struct {
	logf        func(string, ...any)
	mu          sync.Mutex
	cmd         *exec.Cmd
	port        int
	binPath     string
	stopped     bool
	supervising bool
	startupErr  string
	faultKind   OccupyKind
	occupier    *Occupier
	errLines    []string
}

// New constructs a Manager. logf is used for diagnostics.
func New(logf func(string, ...any)) *Manager {
	return &Manager{logf: logf}
}

// Port returns the port the backend is serving on, or 0 if not up.
func (m *Manager) Port() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.port
}

// StartupError returns a user-facing startup failure message, or "" when
// the backend started successfully. Non-empty means the UI must show a
// blocking first-screen error.
func (m *Manager) StartupError() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.startupErr
}

func (m *Manager) setStartupError(msg string) {
	m.mu.Lock()
	m.startupErr = msg
	m.faultKind = OccupyNone
	m.occupier = nil
	m.mu.Unlock()
	m.logf("backend: startup error: %s", msg)
}

func (m *Manager) setScriptStartupError(msg string, kind OccupyKind, occ *Occupier) {
	m.mu.Lock()
	m.startupErr = msg
	m.faultKind = kind
	m.occupier = occ
	m.mu.Unlock()
	m.logf("backend: startup error (%s): %s", kind, msg)
}

func (m *Manager) clearStartupError() {
	m.mu.Lock()
	m.startupErr = ""
	m.faultKind = OccupyNone
	m.occupier = nil
	m.mu.Unlock()
}

// Fault returns the structured state for the first-screen error page.
func (m *Manager) Fault() FaultSnapshot {
	m.mu.Lock()
	defer m.mu.Unlock()
	return FaultSnapshot{
		Message:  m.startupErr,
		Kind:     m.faultKind,
		Occupier: m.occupier,
	}
}

// capture keeps the last N output lines for the error message.
func (m *Manager) capture(line string) {
	m.mu.Lock()
	m.errLines = append(m.errLines, line)
	if len(m.errLines) > maxErrLines {
		m.errLines = m.errLines[len(m.errLines)-maxErrLines:]
	}
	m.mu.Unlock()
}

func (m *Manager) lastOutput() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.errLines) == 0 {
		return ""
	}
	return strings.Join(m.errLines, "\n")
}

// Start implements the single-instance policy:
//
//  1. If the port is already up:
//     - old OpenBoss boss → kick it out, then start fresh;
//     - any other process → record the occupier and refuse.
//  2. Otherwise spawn the embedded `boss serve`. The backend binds the
//     fixed configured port (never a random one). A busy port after
//     spawn failure is diagnosed the same way.
//
// startupErr is set on every failure path so the UI can render the
// blocking first-screen error.
func (m *Manager) Start(ctx context.Context) error {
	m.logf("backend: preparing")
	m.clearStartupError()

	if p := readPort(); p > 0 {
		if alive, _ := ping(p); alive {
			if occ, ok := m.findOccupier(p); ok && occ.IsBoss {
				m.logf("backend: port %d held by old boss pid %d; kicking it out", p, occ.PID)
				if err := m.kickOccupier(occ, kickGrace); err != nil {
					m.setScriptStartupError(fmt.Sprintf("检测到旧的 OpenBoss 后端（进程 %d），自动结束失败：%v。请点击下方「结束旧进程」重试。", occ.PID, err), OccupyBoss, occ)
					return err
				}
				m.logf("backend: old boss kicked; port free")
			} else {
				m.setScriptStartupError(busyMessage(occ, p), OccupyForeign, occ)
				return ErrAlreadyRunning
			}
		}
	}

	bin, err := m.materialize()
	if err != nil {
		m.setStartupError("提取后端程序失败：" + err.Error())
		return err
	}
	m.logf("backend: extracted to %s", bin)

	eyeDir, err := eyeembed.Extract(m.logf)
	if err != nil {
		m.setStartupError("提取插件目录失败：" + err.Error())
		return err
	}

	cmd := exec.CommandContext(ctx, bin, "serve")
	cmd.Stdout = m.tagWriter()
	cmd.Stderr = m.tagWriter()
	// OPENBOSS_PARENT_PID lets the center watch this shell and exit if the
	// shell is force-quit (kill -9) — the normal Shutdown hook never runs.
	cmd.Env = append(os.Environ(),
		"OPENBOSS_EYE_DIR="+eyeDir,
		"OPENBOSS_PARENT_PID="+strconv.Itoa(os.Getpid()),
	)

	if err := cmd.Start(); err != nil {
		m.setStartupError("启动后端失败：" + err.Error())
		return fmt.Errorf("spawn: %w", err)
	}
	m.mu.Lock()
	m.cmd = cmd
	m.port = 0
	m.mu.Unlock()
	m.logf("backend: spawned pid=%d", cmd.Process.Pid)

	// Wait for the port handshake (or the process to die).
	deadline := time.Now().Add(startupTimeout)
	for time.Now().Before(deadline) {
		if p := readPort(); p > 0 {
			if alive, _ := ping(p); alive {
				m.mu.Lock()
				m.port = p
				m.mu.Unlock()
				m.logf("backend: listening on port %d", p)
				go m.supervise()
				return nil
			}
		}
		if cmd.ProcessState != nil && cmd.ProcessState.Exited() {
			m.logf("backend: process exited code=%d", cmd.ProcessState.ExitCode())
			break
		}
		time.Sleep(300 * time.Millisecond)
	}

	// Failed to become reachable. Re-check whether the port is held by
	// another process (the boss would have complained "preferred port
	// unavailable") so the UI can explain what happened.
	if p := readPort(); p > 0 {
		if occ, ok := m.findOccupier(p); ok && occ.IsBoss {
			m.setScriptStartupError(fmt.Sprintf("端口 %d 被旧的 OpenBoss 后端占用（进程 %d）。请点击下方「结束旧进程」后再试。", p, occ.PID), OccupyBoss, occ)
		} else if occ != nil {
			m.setScriptStartupError(busyMessage(occ, p), OccupyForeign, occ)
		} else {
			m.setStartupError("端口启动失败，但未检测到占用进程：" + m.lastOutput())
		}
		return ErrAlreadyRunning
	}

	details := m.lastOutput()
	if details == "" {
		details = "后端未能在规定时间内启动"
	}
	m.setStartupError("后端启动失败：\n" + details)
	return errors.New("backend failed to start")
}

// recordPortBusy stores the occupier info in the startup error so the
// error page can show "被以下进程占用：<name> (pid)".
func busyMessage(occ *Occupier, port int) string {
	name, cmdline := "未知进程", ""
	if occ != nil {
		if occ.Name != "" {
			name = occ.Name
		}
		cmdline = " " + occ.Command
	}
	if occ != nil && occ.PID > 0 {
		return fmt.Sprintf("端口 %d 被以下进程占用：%s (PID %d)%s\n\n这不是 OpenBoss 的后端进程，请先手动停止该程序后重试。",
			port, name, occ.PID, cmdline)
	}
	return fmt.Sprintf("端口 %d 被以下进程占用：%s\n\n这不是 OpenBoss 的后端进程，请先手动停止该程序后重试。",
		port, name, cmdline)
}

// OccupierInfo exposes the current port occupier to the error page.
func (m *Manager) OccupierInfo() *Occupier {
	p := readPort()
	if p <= 0 {
		return nil
	}
	occ, ok := m.findOccupier(p)
	if !ok {
		return nil
	}
	return occ
}

// KickOld terminates whatever holds the port. When the occupier is an
// old boss, its parent app process is terminated first so the app's
// supervisor loop cannot respawn the boss. Returns an error when the
// port is still held afterwards. After a successful kick the backend is
// started fresh, so the app becomes usable immediately.
func (m *Manager) KickOld(ctx context.Context) error {
	p := readPort()
	if p <= 0 {
		m.logf("backend: kick: no port file, nothing to kick")
		if err := m.Start(ctx); err != nil {
			return fmt.Errorf("重新启动失败：%v", err)
		}
		return nil
	}
	occ, ok := m.findOccupier(p)
	if !ok || occ == nil {
		m.logf("backend: kick: port free already")
		if err := m.Start(ctx); err != nil {
			return fmt.Errorf("重新启动失败：%v", err)
		}
		return nil
	}
	if !occ.IsBoss {
		return fmt.Errorf("端口 %d 被非 OpenBoss 进程占用（%s, PID %d），不能自动结束，请手动停止", p, occ.Name, occ.PID)
	}
	if err := m.kickOccupier(occ, kickGrace); err != nil {
		return err
	}
	m.logf("backend: kick ok, restarting")
	m.mu.Lock()
	m.stopped = false
	m.mu.Unlock()
	if err := m.Start(ctx); err != nil {
		return fmt.Errorf("重新启动失败：%v", err)
	}
	return nil
}

// kickOccupier terminates the occupier and (for bosses) their parent
// app process, then waits until the port is free.
func (m *Manager) kickOccupier(occ *Occupier, grace time.Duration) error {
	if occ == nil {
		return nil
	}
	// Terminate the parent app first for boss processes: otherwise the
	// old app's supervisor loop respawns the boss within a second and
	// steals the port right back.
	if occ.IsBoss && occ.AppPID > 0 {
		m.logf("backend: kick: terminating parent app pid %d", occ.AppPID)
		_ = signalProcess(occ.AppPID)
	}
	m.logf("backend: kick: terminating occupier pid %d (%s)", occ.PID, occ.Name)
	_ = signalProcess(occ.PID)

	deadline := time.Now().Add(grace)
	for time.Now().Before(deadline) {
		p := readPort()
		if p <= 0 || !portAlive(p) {
			return nil
		}
		time.Sleep(300 * time.Millisecond)
	}
	// Escalate to a hard kill.
	_ = killProcess(occ.PID)
	deadline = time.Now().Add(grace)
	for time.Now().Before(deadline) {
		p := readPort()
		if p <= 0 || !portAlive(p) {
			return nil
		}
		time.Sleep(300 * time.Millisecond)
	}
	return fmt.Errorf("进程 %d 未能退出，端口仍被占用", occ.PID)
}

// findOccupier returns the process currently listening on the fixed
// port. ok is false when the port is free. IsBoss matches an OpenBoss
// center; AppPID is the parent when the owner was spawned by an app.
func (m *Manager) findOccupier(port int) (*Occupier, bool) {
	pids := listeningPIDs(port)
	if len(pids) == 0 {
		return nil, false
	}
	pid := pids[0]
	info := processInfo(pid)
	occ := &Occupier{PID: pid, Name: info.name, Command: info.command}
	occ.IsBoss = looksLikeBoss(info.command)
	if occ.IsBoss {
		if ppid := parentPID(pid); ppid > 0 {
			occ.AppPID = ppid
		}
	}
	return occ, true
}

// looksLikeBoss guesses whether a command line belongs to an OpenBoss
// center backend.
func looksLikeBoss(command string) bool {
	if strings.Contains(command, "boss serve") {
		return true
	}
	fields := strings.Fields(command)
	if len(fields) == 0 {
		return false
	}
	base := filepath.Base(fields[0])
	return strings.TrimSuffix(base, ".exe") == "boss"
}

// portAlive reports whether something answers on the fixed port.
func portAlive(p int) bool {
	alive, _ := ping(p)
	return alive
}

// Stop terminates the subprocess and marks the manager as intentionally
// stopped (supervise then bails out). Safe to call multiple times.
func (m *Manager) Stop() {
	m.mu.Lock()
	cmd := m.cmd
	if m.stopped {
		m.mu.Unlock()
		return
	}
	m.stopped = true
	m.mu.Unlock()
	if cmd == nil || cmd.Process == nil {
		return
	}
	m.logf("backend: stopping pid=%d", cmd.Process.Pid)
	_ = cmd.Process.Signal(os.Interrupt)
	done := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		_ = cmd.Process.Kill()
	}
}

// supervise watches our own subprocess and respawns it when it crashes,
// mirroring the supervisor loop in start.sh (the /api/admin/restart
// handler relies on it). A crash frees the fixed port, so a respawn of
// the same instance never violates the single-instance rule.
func (m *Manager) supervise() {
	m.mu.Lock()
	if m.supervising {
		m.mu.Unlock()
		return
	}
	m.supervising = true
	cmd := m.cmd
	stopped := m.stopped
	m.mu.Unlock()
	if cmd == nil {
		return
	}
	err := cmd.Wait()
	m.logf("backend: exited err=%v", err)

	m.mu.Lock()
	stopped = m.stopped
	m.mu.Unlock()
	if stopped {
		return
	}

	// If another instance is answering, defer to it.
	if p := readPort(); p > 0 {
		if alive, _ := ping(p); alive {
			m.logf("backend: another instance took over; not respawning")
			return
		}
	}
	m.logf("backend: restarting in 1s")
	time.Sleep(time.Second)
	m.mu.Lock()
	m.cmd = nil
	m.startupErr = ""
	m.mu.Unlock()
	if err := m.Start(context.Background()); err != nil && !errors.Is(err, ErrAlreadyRunning) {
		m.logf("backend: respawn failed: %v", err)
	}
}

// tagWriter tees backend output to both the log file and the captured
// error buffer.
func (m *Manager) tagWriter() io.Writer {
	pr, pw := io.Pipe()
	go func() {
		sc := bufio.NewScanner(pr)
		for sc.Scan() {
			line := sc.Text()
			m.capture(line)
			if m.logf != nil {
				m.logf("boss: %s", line)
			}
		}
	}()
	return pw
}

// materialize writes the embedded boss binary to a per-user directory
// and chmod's it executable. The path is cached across runs.
func (m *Manager) materialize() (string, error) {
	if m.binPath != "" {
		if _, err := os.Stat(m.binPath); err == nil {
			return m.binPath, nil
		}
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	dir := filepath.Join(home, ".openboss", "bin")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	path := filepath.Join(dir, "boss"+binaryExt())
	if err := os.WriteFile(path, bossBinary, 0o755); err != nil {
		return "", err
	}
	m.binPath = path
	return path, nil
}

func readPort() int {
	path := filepath.Join(mustHome(), portFile)
	raw, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	var n int
	_, _ = fmt.Sscan(string(raw), &n)
	if n <= 0 || n > 65535 {
		return 0
	}
	return n
}

func mustHome() string {
	h, _ := os.UserHomeDir()
	return h
}

func binaryExt() string {
	if runtime.GOOS == "windows" {
		return ".exe"
	}
	return ""
}

func ping(p int) (bool, error) {
	url := fmt.Sprintf("http://127.0.0.1:%d/api/state", p)
	c := &http.Client{Timeout: 700 * time.Millisecond}
	resp, err := c.Get(url)
	if err != nil {
		return false, err
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	return resp.StatusCode < 500, nil
}
