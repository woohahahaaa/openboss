package monitor

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSwitch_defaultsOn(t *testing.T) {
	s := New("")
	if !s.Enabled() {
		t.Fatal("a fresh switch without a file must default to enabled")
	}
}

func TestSwitch_persistsAcrossReopen(t *testing.T) {
	path := filepath.Join(t.TempDir(), "monitor.json")
	s := New(path)
	if err := s.Set(false); err != nil {
		t.Fatalf("Set(false): %v", err)
	}
	if s.Enabled() {
		t.Fatal("switch must report disabled after Set(false)")
	}
	reopened := New(path)
	if reopened.Enabled() {
		t.Fatal("reopened switch must read the persisted disabled state")
	}
	if err := s.Set(true); err != nil {
		t.Fatalf("Set(true): %v", err)
	}
	if !New(path).Enabled() {
		t.Fatal("reopened switch must read the persisted enabled state")
	}
}

func TestSwitch_corruptFileDefaultsOn(t *testing.T) {
	path := filepath.Join(t.TempDir(), "monitor.json")
	if err := os.WriteFile(path, []byte("not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	if !New(path).Enabled() {
		t.Fatal("a corrupt monitor file must fall back to enabled (default)")
	}
}

func TestSwitch_inMemorySet(t *testing.T) {
	s := New("")
	if err := s.Set(false); err != nil {
		t.Fatalf("in-memory Set(false): %v", err)
	}
	if s.Enabled() {
		t.Fatal("in-memory switch must honor Set(false)")
	}
}
