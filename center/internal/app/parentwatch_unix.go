//go:build !windows

// Watchdog for the desktop-app-managed boss instance.
package app

import (
	"os"
	"strconv"
	"syscall"
	"time"
)

// const envParentPID is the env var the OpenBoss desktop shell sets before
// spawning `boss serve`: the shell's own PID. When set, the center treats the
// shell as its parent and exits as soon as that process disappears — even if
// the shell was force-quit (kill -9), which never runs the regular shutdown
// hooks. Manual/dev launches (start.sh, start-dev.sh) do not set it, so they
// keep the historical behavior.
const envParentPID = "OPENBOSS_PARENT_PID"

// maybeWatchParent starts a background liveness probe on the app shell PID
// when OPENBOSS_PARENT_PID is present. It is advisory-by-design: no error
// return, no coupling to the busy signal loop — just an os.Exit after a grace
// period once the parent is gone.
func maybeWatchParent(logf func(string, ...interface{})) {
	raw := os.Getenv(envParentPID)
	if raw == "" {
		return
	}
	parentPID, err := strconv.Atoi(raw)
	if err != nil || parentPID <= 0 {
		return
	}
	logf("parent watch: tracking shell pid %d", parentPID)
	go func() {
		gone := 0
		for {
			time.Sleep(2 * time.Second)
			err := syscall.Kill(parentPID, 0)
			if err == syscall.ESRCH {
				// Parent is gone. Give the shell a short grace period in case
				// it is mid-restart (e.g. the supervisor respawn races), then
				// exit without touching state — the sheet is file-mirrored so
				// nothing is lost.
				gone++
				if gone >= 3 {
					logf("parent watch: shell pid %d gone; exiting (force-quit protection)")
					os.Exit(0)
				}
				continue
			}
			gone = 0
		}
	}()
}
