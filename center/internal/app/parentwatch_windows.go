//go:build windows

// Watchdog for the desktop-app-managed boss instance (Windows):
// no-op. A force-killed shell leaves the center running; the next OpenBoss
// startup reclaims the port via the kick-out logic, so no extra liveness
// polling is needed here.
package app

// maybeWatchParent does nothing on Windows.
func maybeWatchParent(logf func(string, ...interface{})) {
	_ = logf
}
