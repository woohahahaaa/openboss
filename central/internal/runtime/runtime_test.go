package runtime

import (
	"os"
	"path/filepath"
	"testing"
)

func TestAddList_round_trip(t *testing.T) {
	s := New(filepath.Join(t.TempDir(), "log.json"))
	s.Add("opencode", "S1", "poll", "ok")
	s.Add("openclaw", "", "enqueue", "quiet 300s")

	// List returns newest first (index 0 = the most recent decision).
	entries := s.List()
	if len(entries) != 2 {
		t.Fatalf("entries = %d; want 2", len(entries))
	}
	if entries[0].ID != 2 || entries[0].Kind != "enqueue" || entries[0].SID != "" {
		t.Fatalf("newest entry = %#v", entries[0])
	}
	if entries[1].ID != 1 || entries[1].Kind != "poll" || entries[1].Text != "ok" || entries[1].Agent != "opencode" || entries[1].SID != "S1" {
		t.Fatalf("oldest entry = %#v", entries[1])
	}
}

func TestNew_reloads_file_and_preserves_next_id(t *testing.T) {
	path := filepath.Join(t.TempDir(), "log.json")
	s := New(path)
	s.Add("opencode", "S1", "poll", "ok")

	reloaded := New(path)
	if len(reloaded.List()) != 1 {
		t.Fatalf("reloaded entries = %d; want 1", len(reloaded.List()))
	}
	reloaded.Add("opencode", "S2", "poll", "not_found")
	newest := reloaded.List()[0]
	if newest.ID != 2 {
		t.Fatalf("reloaded nextID continuation: newest.ID = %d; want 2", newest.ID)
	}
}

func TestClear_deletes_backing_file(t *testing.T) {
	path := filepath.Join(t.TempDir(), "log.json")
	s := New(path)
	s.Add("opencode", "S1", "poll", "ok")
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("log file missing after Add: %v", err)
	}

	s.Clear()
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("log file still exists after Clear: %v", err)
	}
	if entries := s.List(); len(entries) != 0 {
		t.Fatalf("entries after Clear = %d; want 0", len(entries))
	}

	// A fresh store over the same path must come back empty (no resurrection).
	fresh := New(path)
	if entries := fresh.List(); len(entries) != 0 {
		t.Fatalf("fresh store after Clear = %d; want 0 (file was deleted)", len(entries))
	}
}

func TestHistoryLimit_caps_entries(t *testing.T) {
	s := New(filepath.Join(t.TempDir(), "log.json"))
	for i := 0; i < HistoryLimit+25; i++ {
		s.Add("opencode", "S", "poll", "ok")
	}
	entries := s.List()
	if len(entries) != HistoryLimit {
		t.Fatalf("entries = %d; want %d", len(entries), HistoryLimit)
	}
	// Newest first: index 0 is the largest ID (oldest 25 were dropped on write).
	if entries[0].ID != HistoryLimit+25 {
		t.Fatalf("newest kept ID = %d; want %d (oldest 25 dropped)", entries[0].ID, HistoryLimit+25)
	}
	if last := entries[len(entries)-1]; last.ID != 26 {
		t.Fatalf("oldest kept ID = %d; want 26", last.ID)
	}
}
