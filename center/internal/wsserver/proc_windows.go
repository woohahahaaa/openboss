//go:build windows

package wsserver

import "golang.org/x/sys/windows"

// isLocalProcessPlatform probes whether pid belongs to a live process on this
// host. On Windows we open the process with PROCESS_QUERY_LIMITED_INFORMATION.
func isLocalProcessPlatform(pid int) bool {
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