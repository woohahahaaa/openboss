// Package backend manages the lifecycle of the embedded `boss serve`
// subprocess. It extracts the platform-specific binary from an
// //go:embed blob, writes it to a temp directory, and exec.Command's it.
// The Center writes its dynamic loopback port to ~/.openboss/port — we
// poll that file to discover the port the Wails asset-server proxy
// should forward /api/* to.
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
	"sync"
	"time"

	"github.com/woohahahaaa/wogo/wails/internal/eyeembed"
)

const (
	// portFile is the handshake file Center writes on startup.
	portFile = ".openboss/port"
	// startupTimeout bounds how long we wait for the port to appear.
	startupTimeout = 30 * time.Second
)

// Manager owns the spawned subprocess.
type Manager struct {
	logf       func(string, ...any)
	mu         sync.Mutex
	cmd        *exec.Cmd
	port       int
	binPath    string
	stopOnce   sync.Once
}

// New constructs a Manager. logf is used for diagnostics.
func New(logf func(string, ...any)) *Manager {
	return &Manager{logf: logf}
}

// Port returns the loopback port the backend is currently serving on,
// or 0 if not yet known.
func (m *Manager) Port() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.port
}

// Start extracts the embedded boss binary to a temp dir, spawns it, and
// waits for the port handshake file to appear. If another center is
// already running (dev mode), we use that one instead of spawning.
func (m *Manager) Start(ctx context.Context) error {
	m.logf("backend: preparing")

	// If a running center already wrote a port file we can reuse it.
	if p := readPort(); p > 0 {
		if alive, _ := ping(p); alive {
			m.mu.Lock()
			m.port = p
			m.mu.Unlock()
			m.logf("backend: reusing running center on port %d", p)
			return nil
		}
	}

	bin, err := m.materialize()
	if err != nil {
		return fmt.Errorf("materialize binary: %w", err)
	}
	m.logf("backend: extracted to %s", bin)

	eyeDir, err := eyeembed.Extract(m.logf)
	if err != nil {
		return fmt.Errorf("extract EYE: %w", err)
	}

	cmd := exec.CommandContext(ctx, bin, "serve")
	cmd.Stdout = m.tagWriter("boss")
	cmd.Stderr = m.tagWriter("boss")
	cmd.Env = append(os.Environ(), "OPENBOSS_EYE_DIR="+eyeDir)

	if err := cmd.Start(); err != nil {
		return fmt.Errorf("spawn: %w", err)
	}
	m.mu.Lock()
	m.cmd = cmd
	m.mu.Unlock()
	m.logf("backend: spawned pid=%d", cmd.Process.Pid)

	// Wait for port file to appear (or process to die).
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
		// Process exited?
		if cmd.ProcessState != nil && cmd.ProcessState.Exited() {
			m.logf("backend: process exited code=%d", cmd.ProcessState.ExitCode())
			break
		}
		time.Sleep(300 * time.Millisecond)
	}
	return errors.New("backend did not become reachable")
}

// Stop sends SIGTERM (or process.Kill on Windows) to the subprocess and
// waits briefly for it to exit.
func (m *Manager) Stop() {
	m.stopOnce.Do(func() {
		m.mu.Lock()
		cmd := m.cmd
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
			<-done
		}
	})
}

// supervise watches the subprocess and respawns it on crash, mirroring
// the supervisor loop in start.sh. We never respawn once Stop() ran.
func (m *Manager) supervise() {
	m.mu.Lock()
	cmd := m.cmd
	m.mu.Unlock()
	if cmd == nil {
		return
	}
	err := cmd.Wait()
	m.logf("backend: exited err=%v", err)

	m.mu.Lock()
	stopped := m.cmd == nil
	m.mu.Unlock()
	if stopped {
		return
	}

	// If another instance is already answering, defer to it.
	if p := readPort(); p > 0 {
		if alive, _ := ping(p); alive {
			m.logf("backend: another instance took over; not respawning")
			return
		}
	}
	m.logf("backend: restarting in 1s")
	time.Sleep(time.Second)
	if err := m.Start(context.Background()); err != nil {
		m.logf("backend: respawn failed: %v", err)
	}
}

func (m *Manager) tagWriter(tag string) io.Writer {
	if m.logf == nil {
		return io.Discard
	}
	pr, pw := io.Pipe()
	go func() {
		sc := bufio.NewScanner(pr)
		for sc.Scan() {
			m.logf("%s: %s", tag, sc.Text())
		}
	}()
	return pw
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

// materialize writes the embedded boss binary to a per-user temp
// directory and chmod's it executable. The path is cached so the same
// file is reused across runs.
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

// eyeExtractDir returns the directory we extracted the EYE embed into.
func eyeExtractDir() string {
	h, _ := os.UserHomeDir()
	return filepath.Join(h, ".openboss", "eye")
}

// runtime-specific binary extension for temp file naming.
func binaryExt() string {
	if runtime.GOOS == "windows" {
		return ".exe"
	}
	return ""
}