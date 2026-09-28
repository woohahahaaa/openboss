package app

import (
	"encoding/json"
	"path/filepath"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/uiprefs"
)

func TestIsDevVersion(t *testing.T) {
	cases := []struct {
		in   string
		want bool
	}{
		{"0.2.0.dev", true},
		{"0.2.0.dev ", true}, // trailing space tolerated
		{"0.2.0", false},
		{"0.2.0-dev", false}, // only the exact .dev suffix counts
		{"", false},
	}
	for _, c := range cases {
		if got := isDevVersion(c.in); got != c.want {
			t.Fatalf("isDevVersion(%q) = %v, want %v", c.in, got, c.want)
		}
	}
}

func TestDevSwitchOnReadsDevmodeView(t *testing.T) {
	s, err := uiprefs.LoadFrom(filepath.Join(t.TempDir(), "uiprefs.json"))
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	// Settings UI writes "1"/"0" strings via putUiPrefs.
	s.Set(devmodeView, "openclaw", json.RawMessage(`"1"`))
	s.Set(devmodeView, "workbuddy", json.RawMessage(`"0"`))
	if !devSwitchOn(s, "openclaw") {
		t.Fatal("openclaw switch on, want true")
	}
	if devSwitchOn(s, "workbuddy") {
		t.Fatal("workbuddy switch off, want false")
	}
	if devSwitchOn(s, "opencode") {
		t.Fatal("unset switch must default to off")
	}
	if devSwitchOn(nil, "openclaw") {
		t.Fatal("nil store must default to off")
	}
}

func TestDevEnabledFor(t *testing.T) {
	s, err := uiprefs.LoadFrom(filepath.Join(t.TempDir(), "uiprefs.json"))
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	s.Set(devmodeView, "openclaw", json.RawMessage(`"1"`))
	versions := map[string]string{"opencode": "0.2.0", "openclaw": "0.2.0.dev", "workbuddy": "0.2.0.dev"}
	if !devEnabledFor(s, versions, "opencode") {
		t.Fatal("non-dev agent must always be enabled")
	}
	if !devEnabledFor(s, versions, "openclaw") {
		t.Fatal("dev agent with switch on must be enabled")
	}
	if devEnabledFor(s, versions, "workbuddy") {
		t.Fatal("dev agent with switch off must be disabled")
	}
}
