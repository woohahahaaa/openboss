//go:build darwin || linux

package backend

import (
	"os/exec"
	"strconv"
	"strings"
	"syscall"
)

// listeningPIDs returns the PIDs of processes listening on the loopback
// port, via lsof (darwin/linux). Order is best-effort; port occupiers
// are usually a single process.
func listeningPIDs(port int) []int {
	out, err := exec.Command("lsof", "-nP", "-iTCP:"+strconv.Itoa(port), "-sTCP:LISTEN", "-t").Output()
	if err != nil {
		return nil
	}
	var pids []int
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if pid, err := strconv.Atoi(line); err == nil {
			pids = append(pids, pid)
		}
	}
	return pids
}

type procInfo struct {
	name    string
	command string
}

// processInfo fetches the command line of a PID via ps.
func processInfo(pid int) procInfo {
	out, err := exec.Command("ps", "-p", strconv.Itoa(pid), "-o", "command=").Output()
	if err != nil {
		return procInfo{name: "pid " + strconv.Itoa(pid)}
	}
	cmd := strings.TrimSpace(string(out))
	name := cmd
	if idx := strings.Index(name, " "); idx > 0 {
		name = name[:idx]
	}
	name = strings.TrimSpace(strings.Trim(name, "'\""))
	return procInfo{name: name, command: cmd}
}

// parentPID returns the parent pid of the process, or 0.
func parentPID(pid int) int {
	out, err := exec.Command("ps", "-p", strconv.Itoa(pid), "-o", "ppid=").Output()
	if err != nil {
		return 0
	}
	ppid, err := strconv.Atoi(strings.TrimSpace(string(out)))
	if err != nil {
		return 0
	}
	return ppid
}

// signalProcess sends SIGTERM to the pid (graceful stop).
func signalProcess(pid int) error {
	return syscall.Kill(pid, syscall.SIGTERM)
}

// killProcess sends SIGKILL to the pid.
func killProcess(pid int) error {
	return syscall.Kill(pid, syscall.SIGKILL)
}