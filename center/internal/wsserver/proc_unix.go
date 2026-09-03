//go:build unix

package wsserver

import (
	"errors"
	"syscall"
)

// isLocalProcessPlatform probes whether pid belongs to a live process on this
// host. Signal 0 never delivers: nil means exists, EPERM means exists but
// owned by another user, ESRCH means gone.
func isLocalProcessPlatform(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}