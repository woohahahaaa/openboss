package overrides

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func tempPath(t *testing.T) string {
	t.Helper()
	return filepath.Join(t.TempDir(), "quiet-overrides.json")
}

func TestNewMissingFileYieldsEmptyStore(t *testing.T) {
	s, err := New(tempPath(t))
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if _, ok := s.Lookup("nope"); ok {
		t.Fatal("empty store returned a value")
	}
	if len(s.Snapshot()) != 0 {
		t.Fatal("empty store snapshot not empty")
	}
}

func TestSetLookupRoundtrip(t *testing.T) {
	s, err := New(tempPath(t))
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := s.Set("S1", 180, 1731302400); err != nil {
		t.Fatalf("Set: %v", err)
	}
	if got, ok := s.Lookup("S1"); !ok || got != 180 {
		t.Fatalf("Lookup(S1) = (%d,%v), want (180,true)", got, ok)
	}
}

func TestPersistsAcrossReload(t *testing.T) {
	path := tempPath(t)
	s, err := New(path)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := s.Set("S1", 240, 1731302400); err != nil {
		t.Fatalf("Set: %v", err)
	}
	s2, err := New(path)
	if err != nil {
		t.Fatalf("New reload: %v", err)
	}
	if got, ok := s2.Lookup("S1"); !ok || got != 240 {
		t.Fatalf("after reload Lookup = (%d,%v), want (240,true)", got, ok)
	}
}

func TestCleanupTriggersPastCapacity(t *testing.T) {
	path := tempPath(t)
	s, err := New(path)
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	now := int64(1_700_000_000)
	stale := now - int64((3 * 24 * time.Hour) / time.Second)
	for i := 0; i < Capacity; i++ {
		if err := s.Set(sessionIDFor(i), 300, stale); err != nil {
			t.Fatalf("seed Set: %v", err)
		}
	}
	if got := len(s.Snapshot()); got != Capacity {
		t.Fatalf("seed count = %d, want %d", got, Capacity)
	}

	if err := s.Set("NEW", 300, now); err != nil {
		t.Fatalf("trigger Set: %v", err)
	}

	got := s.Snapshot()
	if len(got) != Capacity {
		t.Fatalf("after cleanup count = %d, want %d", len(got), Capacity)
	}
	foundNew := false
	for _, o := range got {
		if o.SessionID == "NEW" {
			foundNew = true
			continue
		}
		if o.UpdatedAt < stale {
			t.Fatalf("cleanup kept a stale entry: %+v", o)
		}
	}
	if !foundNew {
		t.Fatal("new entry dropped by cleanup")
	}
}

func TestCleanupNeverDeletesFreshEntries(t *testing.T) {
	path := tempPath(t)
	s, err := New(path)
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	now := int64(1_700_000_000)
	for i := 0; i < Capacity; i++ {
		if err := s.Set(sessionIDFor(i), 300, now); err != nil {
			t.Fatalf("Set: %v", err)
		}
	}
	if err := s.Set("TRIGGER", 300, now); err != nil {
		t.Fatalf("Set: %v", err)
	}
	if got := len(s.Snapshot()); got != Capacity {
		t.Fatalf("expected %d entries kept, got %d", Capacity, got)
	}
	for _, o := range s.Snapshot() {
		if o.UpdatedAt != now {
			t.Fatalf("entry has wrong timestamp: %+v", o)
		}
	}
}

func TestAtomicWriteLeavesNoTempFile(t *testing.T) {
	path := tempPath(t)
	s, err := New(path)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := s.Set("S1", 60, 1731302400); err != nil {
		t.Fatalf("Set: %v", err)
	}
	if _, err := os.Stat(path + ".tmp"); !os.IsNotExist(err) {
		t.Fatalf("temp file should not remain; stat err=%v", err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	var parsed struct {
		Overrides []Override `json:"overrides"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil {
		t.Fatalf("parse: %v", err)
	}
	if len(parsed.Overrides) != 1 || parsed.Overrides[0].SessionID != "S1" {
		t.Fatalf("unexpected file contents: %v", parsed)
	}
}

func TestSetZeroTimestampUsesNow(t *testing.T) {
	saved := Now
	Now = func() int64 { return 42 }
	defer func() { Now = saved }()

	s, err := New(tempPath(t))
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := s.Set("S1", 60, 0); err != nil {
		t.Fatalf("Set: %v", err)
	}
	if got := s.Snapshot(); len(got) != 1 || got[0].UpdatedAt != 42 {
		t.Fatalf("Snapshot = %+v, want one entry with UpdatedAt=42", got)
	}
}

func sessionIDFor(i int) string {
	if i == 0 {
		return "S0"
	}
	out := ""
	for i > 0 {
		out = string(rune('0'+i%10)) + out
		i /= 10
	}
	return "S" + out
}
