//go:build windows

package backend

import (
	"os/exec"
	"strconv"
	"strings"
)

// listeningPIDs returns the PIDs of processes listening on the port via
// netstat (Windows syntax).
func listeningPIDs(port int) []int {
	out, err := exec.Command("netstat", "-ano").Output()
	if err != nil {
		return nil
	}
	target := ":" + strconv.Itoa(port)
	var pids []int
	for _, line := range strings.Split(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 5 {
			continue
		}
		local := fields[1]
		state := strings.ToUpper(fields[3])
		if state != "LISTENING" {
			continue
		}
		if !strings.HasSuffix(local, target) {
			continue
		}
		if pid, err := strconv.Atoi(fields[4]); err == nil {
			pids = append(pids, pid)
		}
	}
	return pids
}

type procInfo struct {
	name    string
	command string
}

// processInfo fetches the process name + command line via tasklist /
// wmic, whichever is available. Windows tasklist has no command line,
// so we use wmic when present and fall back to just the name.
func processInfo(pid int) procInfo {
	if out, err := exec.Command("wmic", "process", "where", "ProcessId="+strconv.Itoa(pid), "get", "Name,CommandLine", "/value").Output(); err == nil {
		s := string(out)
		var name, cmd string
		for _, line := range strings.Split(s, "\n") {
			line = strings.TrimSpace(line)
			switch {
			case strings.HasPrefix(line, "Name="):
				name = strings.TrimPrefix(line, "Name=")
			case strings.HasPrefix(line, "CommandLine="):
				cmd = strings.TrimPrefix(line, "CommandLine=")
			}
		}
		return procInfo{name: name, command: cmd}
	}
	if out, err := exec.Command("tasklist", "/FI", "PID eq "+strconv.Itoa(pid), "/FO", "CSV", "/NH").Output(); err == nil {
		fields := strings.Split(strings.TrimSpace(string(out)), ",")
		if len(fields) > 0 {
			name := strings.Trim(fields[0], "\"")
			return procInfo{name: name, command: name}
		}
	}
	return procInfo{name: "pid " + strconv.Itoa(pid)}
}

// parentPID returns the parent pid of the process via wmic.
func parentPID(pid int) int {
	out, err := exec.Command("wmic", "process", "where", "ProcessId="+strconv.Itoa(pid), "get", "ParentProcessId", "/value").Output()
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "ParentProcessId=") {
			ppid, err := strconv.Atoi(strings.TrimPrefix(line, "ParentProcessId="))
			if err == nil {
				return ppid
			}
		}
	}
	return 0
}

// signalProcess on Windows maps to taskkill without /F (graceful).
func signalProcess(pid int) error {
	return exec.Command("taskkill", "/PID", strconv.Itoa(pid)).Run()
}

// killProcess on Windows maps to taskkill /F.
func killProcess(pid int) error {
	return exec.Command("taskkill", "/PID", strconv.Itoa(pid), "/F").Run()
}