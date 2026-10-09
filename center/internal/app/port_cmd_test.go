package app

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/config"
)

// TestRunPortPersists covers the creation-time port parameter: `boss port N`
// writes the value into config.json so the autostart service keeps using it.
func TestRunPortPersists(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	if err := runPort([]string{"19001"}); err != nil {
		t.Fatalf("runPort: %v", err)
	}
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Port != 19001 {
		t.Fatalf("Port = %d, want 19001", cfg.Port)
	}

	for _, bad := range []string{"0", "70000", "abc"} {
		if err := runPort([]string{bad}); err == nil {
			t.Errorf("runPort(%q) must fail", bad)
		}
	}
}
