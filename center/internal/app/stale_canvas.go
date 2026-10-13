// Stale-canvas safeguard reporting. The rebuild itself lives in
// topologystore (the feature-marker check is the only load-time canvas
// migration left); this is the startup side of it: one log line per rebuilt
// canvas slot (the note names the missing features and the backup path) plus a
// one-line count when anything was rebuilt.
package app

// logStaleCanvasRebuilds prints the stale-canvas rebuild report and returns the
// number of rebuilt canvas slots. rebuildErr (why the safeguard left a stale
// canvas in place) is logged as a skip line — the canvas then keeps running as
// stored. Passing the notes in keeps the format testable without a live store.
func logStaleCanvasRebuilds(notes []string, rebuildErr error, logf func(string, ...interface{})) int {
	rebuilt := 0
	for _, note := range notes {
		logf("topology: %s", note)
		rebuilt++
	}
	if rebuilt > 0 {
		logf("topology: rebuilt %d stale canvas slot(s) from the factory default", rebuilt)
	}
	if rebuildErr != nil {
		logf("topology: stale canvas rebuild skipped: %v", rebuildErr)
	}
	return rebuilt
}
