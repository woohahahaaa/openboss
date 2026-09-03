//go:build unix

package lock

import (
	"errors"
	"syscall"
)

// isProcessAlive probes whether pid refers to a live process on this host.
// Signal 0 never delivers: nil means exists, EPERM means exists but owned by
// another user, ESRCH means gone.
func isProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}