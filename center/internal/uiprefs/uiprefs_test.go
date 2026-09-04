package uiprefs

import (
	"encoding/json"
	"path/filepath"
	"testing"
)

func TestStoreSetGetViewRoundTrip(t *testing.T) {
	s, err := LoadFrom(filepath.Join(t.TempDir(), "uiprefs.json"))
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	raw, _ := json.Marshal("16em")
	s.Set("debug-console", "col.host", raw)

	got := s.View("debug-console")
	if string(got["col.host"]) != `"16em"` {
		t.Fatalf("view = %v, want col.host=\"16em\"", got)
	}

	// Reload from disk: values survive restart.
	s2, err := LoadFrom(s.path)
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	got2 := s2.View("debug-console")
	if string(got2["col.host"]) != `"16em"` {
		t.Fatalf("reloaded view = %v", got2)
	}
}

func TestStoreDeleteKey(t *testing.T) {
	s, err := LoadFrom(filepath.Join(t.TempDir(), "uiprefs.json"))
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	raw, _ := json.Marshal("1em")
	s.Set("v", "k", raw)
	s.Set("v", "k", nil)
	if got := s.View("v"); len(got) != 0 {
		t.Fatalf("after delete view = %v, want empty", got)
	}
}

func TestMissingFileStartsEmpty(t *testing.T) {
	s, err := LoadFrom(filepath.Join(t.TempDir(), "nope", "uiprefs.json"))
	if err != nil {
		t.Fatalf("load missing: %v", err)
	}
	if got := s.View("x"); len(got) != 0 {
		t.Fatalf("empty store view = %v", got)
	}
}