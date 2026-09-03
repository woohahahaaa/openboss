// Package backend manages the lifecycle of the embedded `boss serve`
// subprocess. It extracts the platform-specific binary from an
// //go:embed blob, writes it to a per-user directory, and spawns it.
//
// Single-instance policy: the center uses a fixed configured port and a
// lock file, so at most one center may run per machine. This package
// refuses to start when another center is already answering, and it
// surfaces the first-screen startup error to the UI instead.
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
)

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
	m.mu.Unlock()
	m.logf("backend: startup error: %s", msg)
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
//  1. If a center is already answering on the fixed port, this counts as
//     "already running" — we refuse to start a second one and report it.
//  2. Otherwise we spawn the embedded `boss serve`. The backend itself
//     binds the fixed configured port (never a random one) — a busy port
//     makes it exit with an error, which we surface verbatim.
//
// startupErr is set on every failure path so the UI can render the
// blocking first-screen error.
func (m *Manager) Start(ctx context.Context) error {
	m.logf("backend: preparing")

	// 1. Another instance already running? Refuse to start a second one.
	if p := readPort(); p > 0 {
		if alive, _ := ping(p); alive {
			m.mu.Lock()
			m.port = p
			m.mu.Unlock()
			m.setStartupError(fmt.Sprintf("OpenBoss 已在运行（端口 %d）。如果你刚修复了配置或需要重启，请先退出旧实例，再打开本应用。", p))
			return ErrAlreadyRunning
		}
	}

	// 2. Extract + spawn. EYE must already be extracted before spawn:
	//    boss discovers plugins via OPENBOSS_EYE_DIR.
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
	cmd.Env = append(os.Environ(), "OPENBOSS_EYE_DIR="+eyeDir)

	if err := cmd.Start(); err != nil {
		m.setStartupError("启动后端失败：" + err.Error())
		return fmt.Errorf("spawn: %w", err)
	}
	m.mu.Lock()
	m.cmd = cmd
	m.mu.Unlock()
	m.logf("backend: spawned pid=%d", cmd.Process.Pid)

	// 3. Wait for the port handshake (or the process to die).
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

	// 4. Failed to become reachable. Prefer the backend's own output (it
	//    tells us "preferred port N unavailable" / "a center service is
	//    already running" / config errors).
	details := m.lastOutput()
	if details == "" {
		details = "后端未能在规定时间内启动"
	}
	m.setStartupError("后端启动失败：\n" + details)
	return errors.New("backend failed to start")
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

// ErrAlreadyRunning reports that a center is already up and the app
// must not start a second one.
var ErrAlreadyRunning = errors.New("center already running")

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
