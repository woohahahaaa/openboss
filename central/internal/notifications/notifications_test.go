package notifications

import (
	"fmt"
	"testing"
)

// TestAddAndList verifies items are appended and exposed in order.
func TestAddAndList(t *testing.T) {
	s := &Store{path: t.TempDir() + "/notifications.json"}
	for i := 0; i < 3; i++ {
		s.Add(fmt.Sprintf("msg-%d", i), "success")
	}
	got := s.List()
	if len(got) != 3 {
		t.Fatalf("List() returned %d items, want 3", len(got))
	}
	for i, item := range got {
		want := fmt.Sprintf("msg-%d", i)
		if item.Text != want {
			t.Errorf("item %d text = %q, want %q", i, item.Text, want)
		}
		if item.Kind != "success" {
			t.Errorf("item %d kind = %q, want success", i, item.Kind)
		}
		if item.Time == "" {
			t.Errorf("item %d time is empty", i)
		}
	}
}

// TestAddRespectsCap verifies items beyond HistoryLimit drop the oldest.
func TestAddRespectsCap(t *testing.T) {
	s := &Store{path: t.TempDir() + "/notifications.json"}
	for i := 0; i < HistoryLimit+5; i++ {
		s.Add(fmt.Sprintf("msg-%d", i), "success")
	}
	got := s.List()
	if len(got) != HistoryLimit {
		t.Fatalf("List() returned %d items, want %d", len(got), HistoryLimit)
	}
	if got[0].Text != fmt.Sprintf("msg-%d", 5) {
		t.Errorf("first item = %q, want oldest-of-the-trimmed", got[0].Text)
	}
	if got[len(got)-1].Text != fmt.Sprintf("msg-%d", HistoryLimit+4) {
		t.Errorf("last item = %q, want newest", got[len(got)-1].Text)
	}
}

// TestLoadPersisted verifies LoadFrom picks up items written by a prior Add.
func TestLoadPersisted(t *testing.T) {
	dir := t.TempDir()
	path := dir + "/notifications.json"
	s, err := LoadFrom(path)
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	s.Add("first", "success")
	s.Add("second", "error")

	reloaded, err := LoadFrom(path)
	if err != nil {
		t.Fatalf("reload LoadFrom: %v", err)
	}
	got := reloaded.List()
	if len(got) != 2 {
		t.Fatalf("reloaded List() = %d items, want 2", len(got))
	}
	if got[0].Text != "first" || got[1].Text != "second" {
		t.Errorf("reloaded order wrong: %+v", got)
	}
	if got[1].Kind != "error" {
		t.Errorf("reloaded kind = %q, want error", got[1].Kind)
	}
}

// TestLoadMissingFile ensures a missing file is treated as an empty store.
func TestLoadMissingFile(t *testing.T) {
	s, err := LoadFrom(t.TempDir() + "/does-not-exist.json")
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if got := s.List(); len(got) != 0 {
		t.Fatalf("empty store List() = %d items, want 0", len(got))
	}
}
