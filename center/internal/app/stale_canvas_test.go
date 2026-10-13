package app

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

// TestLogStaleCanvasRebuilds pins the startup report of the feature-marker
// rebuild — now the only mechanism that handles an old canvas: one line per
// rebuilt slot carrying the topologystore note verbatim (missing features +
// backup path), a one-line count when anything was rebuilt, and silence on a
// clean start. A skipped rebuild (backup/persist failure) is reported too.
func TestLogStaleCanvasRebuilds(t *testing.T) {
	var logs []string
	logf := func(format string, args ...interface{}) { logs = append(logs, fmt.Sprintf(format, args...)) }

	// Clean start: nothing rebuilt, nothing logged.
	if got := logStaleCanvasRebuilds(nil, nil, logf); got != 0 || len(logs) != 0 {
		t.Fatalf("clean start should be silent: rebuilt=%d logs=%v", got, logs)
	}

	// One stale canvas: the note verbatim + the count.
	note := "stored canvas lacks deleted-branch, deadline-trigger, rebuilt from factory default (backup: /tmp/topology.json.bak-20261013-120000)"
	if got := logStaleCanvasRebuilds([]string{note}, nil, logf); got != 1 {
		t.Fatalf("rebuilt count = %d, want 1", got)
	}
	if len(logs) != 2 {
		t.Fatalf("expected note + count line, got %v", logs)
	}
	if logs[0] != "topology: "+note {
		t.Fatalf("note line = %q", logs[0])
	}
	if !strings.Contains(logs[0], "rebuilt from factory default (backup: ") {
		t.Fatalf("note line lost the rebuild/backup wording: %q", logs[0])
	}
	if logs[1] != "topology: rebuilt 1 stale canvas slot(s) from the factory default" {
		t.Fatalf("count line = %q", logs[1])
	}

	// Two slots rebuilt with a skip error: both notes, the count, the skip line.
	logs = nil
	second := "stored default canvas lacks frozen, rebuilt from factory default (backup: /tmp/topology.json.bak-2)"
	skipped := errors.New("write backup: permission denied")
	if got := logStaleCanvasRebuilds([]string{note, second}, skipped, logf); got != 2 {
		t.Fatalf("rebuilt count = %d, want 2", got)
	}
	if len(logs) != 4 {
		t.Fatalf("expected 2 notes + count + skip, got %v", logs)
	}
	if logs[2] != "topology: rebuilt 2 stale canvas slot(s) from the factory default" {
		t.Fatalf("count line = %q", logs[2])
	}
	if !strings.Contains(logs[3], "stale canvas rebuild skipped") || !strings.Contains(logs[3], "permission denied") {
		t.Fatalf("skip line = %q", logs[3])
	}
}
