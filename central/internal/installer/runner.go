package installer

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// defaultGrace is the time RestartOpenCode waits between SIGTERM and SIGKILL.
const defaultGrace = 3 * time.Second

// Runner abstracts the process lifecycle so the restart procedures can
// be unit-tested without touching the host. All fields are required.
type Runner struct {
	// FindPIDs returns the live PIDs whose comm name matches name.
	// An empty slice (with nil error) means the process is not running.
	FindPIDs func(name string) ([]int, error)
	// FindPIDsByPattern returns the live PIDs whose full command line
	// matches pattern (pgrep -f semantics). Empty match = not running.
	FindPIDsByPattern func(pattern string) ([]int, error)
	// Terminate sends SIGTERM to pid. It is best-effort: if the process
	// is already gone, returning nil is acceptable.
	Terminate func(pid int) error
	// WaitTerminated polls until pid is gone or timeout elapses, and
	// reports whether the process is still alive at the deadline.
	WaitTerminated func(pid int, timeout time.Duration) (alive bool, err error)
	// Kill sends SIGKILL to pid.
	Kill func(pid int) error
	// Spawn starts name in the background (does not wait).
	Spawn func(name string, args ...string) error
	// OnPath reports whether name resolves to a binary on PATH.
	OnPath func(name string) bool
}

// DefaultRunner returns a Runner backed by pgrep, the standard process
// signals, and exec.Command. Suitable for production use on Linux/macOS.
func DefaultRunner() Runner {
	return Runner{
		FindPIDs:           defaultFindPIDs,
		FindPIDsByPattern:  defaultFindPIDsByPattern,
		Terminate:          defaultTerminate,
		WaitTerminated:     defaultWaitTerminated,
		Kill:               defaultKill,
		Spawn:              defaultSpawn,
		OnPath:             defaultOnPath,
	}
}

// defaultFindPIDs shells out to `pgrep -x <name>` and returns the PIDs.
// An empty match (pgrep exit code 1) is reported as (nil, nil), not an
// error — that is the "process is not running" case.
func defaultFindPIDs(name string) ([]int, error) {
	return pgrep("-x", name)
}

// defaultFindPIDsByPattern shells out to `pgrep -f <pattern>` and returns
// the PIDs. An empty match is (nil, nil), not an error.
func defaultFindPIDsByPattern(pattern string) ([]int, error) {
	return pgrep("-f", pattern)
}

func pgrep(flag, arg string) ([]int, error) {
	out, err := exec.Command("pgrep", flag, arg).Output()
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return nil, nil
		}
		return nil, fmt.Errorf("pgrep: %w", err)
	}
	text := strings.TrimSpace(string(out))
	if text == "" {
		return nil, nil
	}
	var pids []int
	for _, line := range strings.Split(text, "\n") {
		pid, err := strconv.Atoi(strings.TrimSpace(line))
		if err != nil {
			return nil, fmt.Errorf("pgrep: invalid pid line %q: %w", line, err)
		}
		pids = append(pids, pid)
	}
	return pids, nil
}

func defaultTerminate(pid int) error {
	return signalProcess(pid, syscall.SIGTERM)
}

func defaultKill(pid int) error {
	return signalProcess(pid, syscall.SIGKILL)
}

func signalProcess(pid int, sig syscall.Signal) error {
	proc, err := os.FindProcess(pid)
	if err != nil {
		// On Unix, FindProcess always succeeds; we still propagate the
		// error in case the platform-specific path returns one.
		return err
	}
	if err := proc.Signal(sig); err != nil {
		if errors.Is(err, os.ErrProcessDone) {
			return nil
		}
		return err
	}
	return nil
}

// defaultWaitTerminated polls process liveness every 50ms until the
// process is gone or the timeout elapses. Liveness is probed with
// signal 0 (no-op).
func defaultWaitTerminated(pid int, timeout time.Duration) (bool, error) {
	deadline := time.Now().Add(timeout)
	for {
		alive, err := processAlive(pid)
		if err != nil {
			return false, err
		}
		if !alive {
			return false, nil
		}
		if time.Now().After(deadline) {
			return true, nil
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func processAlive(pid int) (bool, error) {
	proc, err := os.FindProcess(pid)
	if err != nil {
		return false, err
	}
	if err := proc.Signal(syscall.Signal(0)); err != nil {
		if errors.Is(err, os.ErrProcessDone) {
			return false, nil
		}
		// On Linux/macOS, ESRCH means the process is gone. Other
		// platforms may return other errors; we treat any non-nil
		// error from a no-op signal as "not alive" rather than
		// propagating it.
		return false, nil
	}
	return true, nil
}

func defaultSpawn(name string, args ...string) error {
	cmd := exec.Command(name, args...) // #nosec G204 -- name is supplied by the caller
	if err := cmd.Start(); err != nil {
		return err
	}
	// Detach: do not Wait, do not close stdin/stdout (the new process
	// inherits them and runs independently).
	return nil
}

func defaultOnPath(name string) bool {
	_, err := exec.LookPath(name)
	return err == nil
}