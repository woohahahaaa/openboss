package agentregistry

import (
	"os"
	"path/filepath"
	"testing"
)

func TestRegistryRoundTrip(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agents.json")
	r, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(r.List()) != 0 {
		t.Fatalf("fresh registry should be empty, got %v", r.List())
	}
	if err := r.Add("opencode"); err != nil {
		t.Fatal(err)
	}
	if err := r.Add("workbuddy"); err != nil {
		t.Fatal(err)
	}
	// Add is idempotent.
	if err := r.Add("opencode"); err != nil {
		t.Fatal(err)
	}
	if !r.Has("opencode") {
		t.Fatal("opencode should be present")
	}
	// Reload from disk sees the same set.
	r2, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	got := r2.List()
	want := []string{"opencode", "workbuddy"}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("reloaded list = %v, want %v", got, want)
	}
}

func TestRegistryRemove(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agents.json")
	r, _ := Load(path)
	if err := r.Remove("opencode"); err != ErrNotFound {
		t.Fatalf("removing absent agent = %v, want ErrNotFound", err)
	}
	_ = r.Add("opencode")
	if err := r.Remove("opencode"); err != nil {
		t.Fatal(err)
	}
	if r.Has("opencode") {
		t.Fatal("opencode should be gone")
	}
	// Persisted remove survives a reload.
	r2, _ := Load(path)
	if r2.Has("opencode") {
		t.Fatal("removed agent reappeared after reload")
	}
}

func TestRegistryCorruptFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agents.json")
	if err := os.WriteFile(path, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(path); err == nil {
		t.Fatal("corrupt registry should error, not silently rewrite")
	}
}
