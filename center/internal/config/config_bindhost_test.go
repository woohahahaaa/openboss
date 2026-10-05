package config

import (
	"os"
	"strings"
	"testing"
)

// TestBindHostSaveLoadRoundTrip verifies a configured LAN bind address
// survives save→load and lands in the on-disk override file.
func TestBindHostSaveLoadRoundTrip(t *testing.T) {
	path := t.TempDir() + "/config.json"
	cfg := mustDefaults(t)
	cfg.BindHost = "0.0.0.0"
	if err := SaveTo(path, cfg); err != nil {
		t.Fatalf("SaveTo: %v", err)
	}

	got, err := LoadFrom(path)
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if got.BindHost != "0.0.0.0" {
		t.Errorf("BindHost = %q, want %q after round-trip", got.BindHost, "0.0.0.0")
	}

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read config: %v", err)
	}
	if !strings.Contains(string(raw), `"bindHost"`) {
		t.Errorf("on-disk file misses the bindHost key:\n%s", raw)
	}
}

// TestBindHostDefaultIsEmptyAndNotPersisted verifies the default stays unset
// (empty now means bind all interfaces, LAN reachable) and no bindHost key is
// written when the user did not set one.
func TestBindHostDefaultIsEmptyAndNotPersisted(t *testing.T) {
	path := t.TempDir() + "/config.json"
	def := mustDefaults(t)
	if def.BindHost != "" {
		t.Fatalf("default BindHost = %q, want empty (loopback)", def.BindHost)
	}
	if err := SaveTo(path, def); err != nil {
		t.Fatalf("SaveTo: %v", err)
	}

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read config: %v", err)
	}
	if strings.Contains(string(raw), `"bindHost"`) {
		t.Errorf("on-disk file should not contain bindHost when unset:\n%s", raw)
	}

	got, err := LoadFrom(path)
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if got.BindHost != "" {
		t.Errorf("BindHost = %q after load, want empty", got.BindHost)
	}
}
