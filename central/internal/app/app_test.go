package app

import (
	"path/filepath"
	"testing"

	"github.com/woohahahaaa/wogo/central/internal/overrides"
	"github.com/woohahahaaa/wogo/central/internal/protocol"
	"github.com/woohahahaaa/wogo/central/internal/sheet"
)

func newTestSheet(t *testing.T) (*sheet.Sheet, *overrides.Store, chan string) {
	t.Helper()
	ov, err := overrides.New(filepath.Join(t.TempDir(), "quiet.json"))
	if err != nil {
		t.Fatalf("overrides.New: %v", err)
	}
	sh := sheet.New(5, ov)
	return sh, ov, make(chan string, 8)
}

// TestHandleCommandPauseAlias asserts `/wogo pause` and `/wogo p` pause the
// session instead of being parsed as minutes, and push no error.
func TestHandleCommandPauseAlias(t *testing.T) {
	for _, args := range []string{"pause", "p"} {
		sh, ov, errCh := newTestSheet(t)
		sh.UpsertActive("S1", nil, protocol.Now())

		handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "wogo", Args: args}, sh, ov, 300, errCh)

		n, ok := sh.Find("S1")
		if !ok {
			t.Fatalf("args %q: session missing from sheet", args)
		}
		if n.PausedAt == 0 {
			t.Fatalf("args %q: session not paused", args)
		}
		select {
		case msg := <-errCh:
			t.Fatalf("args %q: unexpected error %q", args, msg)
		default:
		}
	}
}

// TestHandleCommandNumericMinutes asserts a numeric /wogo argument still sets
// the quiet override and does not pause.
func TestHandleCommandNumericMinutes(t *testing.T) {
	sh, ov, errCh := newTestSheet(t)
	sh.UpsertActive("S1", nil, protocol.Now())

	handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "wogo", Args: "30"}, sh, ov, 300, errCh)

	if secs, ok := ov.Lookup("S1"); !ok || secs != 1800 {
		t.Fatalf("override = %d, %v; want 1800, true", secs, ok)
	}
	n, ok := sh.Find("S1")
	if !ok || n.QuietSeconds != 1800 {
		t.Fatalf("QuietSeconds = %d, ok=%v; want 1800, true", n.QuietSeconds, ok)
	}
	if n.PausedAt != 0 {
		t.Fatal("numeric /wogo must not pause")
	}
	select {
	case msg := <-errCh:
		t.Fatalf("unexpected error %q", msg)
	default:
	}
}

// TestHandleCommandDefaultClearsOverride asserts that setting a session's quiet
// threshold equal to the system default removes its override entry instead of
// writing a redundant one, so the session inherits the default.
func TestHandleCommandDefaultClearsOverride(t *testing.T) {
	sh, ov, errCh := newTestSheet(t)
	sh.UpsertActive("S1", nil, protocol.Now())

	handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "wogo", Args: "30"}, sh, ov, 300, errCh)
	if _, ok := ov.Lookup("S1"); !ok {
		t.Fatal("expected seeded override to exist")
	}

	handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "wogo", Args: "5"}, sh, ov, 300, errCh)
	if _, ok := ov.Lookup("S1"); ok {
		t.Fatal("override equal to default must be removed")
	}
	if n, ok := sh.Find("S1"); !ok || n.QuietSeconds != 300 {
		t.Fatalf("QuietSeconds = %d, ok=%v; want 300, true", n.QuietSeconds, ok)
	}
	select {
	case msg := <-errCh:
		t.Fatalf("unexpected error %q", msg)
	default:
	}
}
func TestHandleCommandInvalidMinutes(t *testing.T) {
	sh, ov, errCh := newTestSheet(t)
	sh.UpsertActive("S1", nil, protocol.Now())

	handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "wogo", Args: "abc"}, sh, ov, 300, errCh)

	n, ok := sh.Find("S1")
	if !ok || n.PausedAt != 0 {
		t.Fatal("invalid /wogo argument must not pause")
	}
	select {
	case <-errCh:
	default:
		t.Fatal("invalid /wogo argument must push an error")
	}
}

// TestHandleCommandIgnoresNonWogo asserts commands other than /wogo are
// ignored entirely.
func TestHandleCommandIgnoresNonWogo(t *testing.T) {
	sh, ov, errCh := newTestSheet(t)
	sh.UpsertActive("S1", nil, protocol.Now())

	handleCommand(protocol.CommandPayload{SessionID: "S1", Command: "other", Args: "pause"}, sh, ov, 300, errCh)

	n, ok := sh.Find("S1")
	if !ok || n.PausedAt != 0 {
		t.Fatal("non-wogo command must not pause")
	}
	select {
	case msg := <-errCh:
		t.Fatalf("unexpected error %q", msg)
	default:
	}
}

func TestHandleActiveKeepsPausedSessionPausedForRepeatedAssistantEvents(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	sh.UpsertActive("S1", nil, 1000)
	sh.Pause("S1", 2000)
	log := NewEventLog()

	handleActive(protocol.ActivePayload{SessionID: "S1"}, "opencode", sh, log)
	handleActive(protocol.ActivePayload{SessionID: "S1"}, "opencode", sh, log)

	n, ok := sh.Find("S1")
	if !ok {
		t.Fatal("session missing after assistant activity")
	}
	if n.PausedAt != 2000 {
		t.Fatalf("PausedAt = %d, want 2000 after repeated assistant activity", n.PausedAt)
	}
}

func TestHandleActiveRevivesPausedSessionForUserActivity(t *testing.T) {
	sh, _, _ := newTestSheet(t)
	sh.UpsertActive("S1", nil, 1000)
	sh.Pause("S1", 2000)

	handleActive(protocol.ActivePayload{SessionID: "S1", User: true}, "opencode", sh, NewEventLog())

	n, ok := sh.Find("S1")
	if !ok {
		t.Fatal("session missing after user activity")
	}
	if n.PausedAt != 0 {
		t.Fatalf("PausedAt = %d, want 0 after user activity", n.PausedAt)
	}
}
