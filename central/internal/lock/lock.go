// Package lock implements the central.lock file arbitration for WOGO Central.
// Only one Central instance should monitor a given bridge group at a time.
// The lock file at ~/.wogo/central.lock holds the current owner's nonce, pid,
// and port. The holder checks its own nonce every heartbeat interval; if the
// file has been overwritten by another instance, the old one exits.
package lock

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/woohahahaaa/wogo/central/internal/statepath"
	"syscall"
	"time"
)

const (
	// fileName is the lock file name under ~/.wogo/.
	fileName = "central.lock"
	// checkInterval is how often the holder verifies ownership.
	checkInterval = 12 * time.Second
)

// Lock represents the central.lock file state.
type Lock struct {
	Nonce string `json:"nonce"`
	PID   int    `json:"pid"`
	Port  int    `json:"port"`
}

// newNonce returns a 16-byte hex nonce.
func newNonce() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(fmt.Sprintf("lock: rand read: %v", err))
	}
	return hex.EncodeToString(b)
}

// TryAcquire writes the lock file atomically. It returns an error when the
// file already exists AND the owning process is still alive (checked via PID).
// When the file exists but the PID is dead, the stale lock is replaced.
func TryAcquire(port int) (*Lock, error) {
	path, err := path()
	if err != nil {
		return nil, err
	}
	lk := &Lock{
		Nonce: newNonce(),
		PID:   os.Getpid(),
		Port:  port,
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, fmt.Errorf("lock: create dir: %w", err)
	}
	// Try to read existing lock.
	existing, readErr := read(path)
	if readErr == nil {
		// Check if the owning PID is still alive.
		if isAlive(existing.PID) {
			return nil, fmt.Errorf("lock: another central instance is running (pid=%d, nonce=%s)", existing.PID, existing.Nonce)
		}
		// Stale lock; we will overwrite it.
	}
	if err := write(path, lk); err != nil {
		return nil, err
	}
	return lk, nil
}

// Replace forcefully overwrites the lock file with a new instance, effectively
// killing the old central's arbitration (the old central will detect the stolen
// nonce on its next heartbeat check and exit).
func Replace(port int) (*Lock, error) {
	path, err := path()
	if err != nil {
		return nil, err
	}
	lk := &Lock{
		Nonce: newNonce(),
		PID:   os.Getpid(),
		Port:  port,
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, fmt.Errorf("lock: create dir: %w", err)
	}
	if err := write(path, lk); err != nil {
		return nil, err
	}
	return lk, nil
}

// Release removes the lock file if it is still owned by this instance.
func Release(lk *Lock) {
	path, err := path()
	if err != nil {
		return
	}
	existing, readErr := read(path)
	if readErr != nil {
		return
	}
	if existing.Nonce == lk.Nonce && existing.PID == lk.PID {
		_ = os.Remove(path)
	}
}

// WatchHeartbeat runs a periodic check that the lock file is still owned by this
// instance. If the nonce differs (another central replaced the lock), ctx is
// cancelled. Run in a goroutine; returns when ctx is done.
func WatchHeartbeat(ctx context.Context, cancel context.CancelFunc, lk *Lock) {
	t := time.NewTicker(checkInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			path, err := path()
			if err != nil {
				continue
			}
			existing, readErr := read(path)
			if readErr != nil {
				// Lock file missing — we lost it? Treat as stolen.
				cancel()
				return
			}
			if existing.Nonce != lk.Nonce {
				// Another central took over. Exit.
				cancel()
				return
			}
		}
	}
}

// path returns the lock file path.
func path() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("lock: locate home dir: %w", err)
	}
	return statepath.Path(home, fileName), nil
}

// read deserialises the lock file.
func read(path string) (*Lock, error) {
	raw, err := os.ReadFile(path) // #nosec G304
	if err != nil {
		return nil, err
	}
	var lk Lock
	if err := json.Unmarshal(raw, &lk); err != nil {
		return nil, fmt.Errorf("lock: parse %q: %w", path, err)
	}
	return &lk, nil
}

// write atomically writes the lock file.
func write(path string, lk *Lock) error {
	data, err := json.MarshalIndent(lk, "", "  ")
	if err != nil {
		return fmt.Errorf("lock: encode: %w", err)
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".lock-*.tmp")
	if err != nil {
		return fmt.Errorf("lock: create temp: %w", err)
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(append(data, '\n')); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return fmt.Errorf("lock: write temp: %w", err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("lock: close temp: %w", err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("lock: rename temp into %q: %w", path, err)
	}
	return nil
}

// isAlive checks whether a process with the given PID is running, using
// signal 0 (a pure liveness probe on Unix). os.Signal(nil) must not be used —
// the nil interface converts to an unusable signal and the probe always
// fails, making every lock look stale.
func isAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

// IsRunning reports whether a Central instance currently holds the lock (the
// lock file exists and its owning PID is alive). Used by the `wogo` command to
// decide whether to start a fresh server or attach a TUI client.
func IsRunning() (bool, error) {
	path, err := path()
	if err != nil {
		return false, err
	}
	lk, readErr := read(path)
	if readErr != nil {
		if os.IsNotExist(readErr) {
			return false, nil
		}
		return false, nil
	}
	return lk.PID > 0 && isAlive(lk.PID), nil
}

// CurrentPID returns the PID of the central instance currently holding the
// lock, or 0 when no lock file exists. Unlike IsRunning it does not check that
// the process is alive; callers that need liveness should combine it with
// IsRunning. Used by `wogo stop` / `wogo restart` to find the process to kill.
func CurrentPID() (int, error) {
	path, err := path()
	if err != nil {
		return 0, err
	}
	lk, readErr := read(path)
	if readErr != nil {
		if os.IsNotExist(readErr) {
			return 0, nil
		}
		return 0, nil
	}
	return lk.PID, nil
}
