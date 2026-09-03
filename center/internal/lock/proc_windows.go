//go:build windows

package lock

import "golang.org/x/sys/windows"

// isProcessAlive probes whether pid refers to a live process on this host.
// On Windows we open the process with PROCESS_QUERY_LIMITED_INFORMATION;
// ERROR_INVALID_PARAMETER / ERROR_NOT_FOUND means the PID is gone.
func isProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	windows.CloseHandle(h)
	return true
}