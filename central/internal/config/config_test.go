package config

import (
	"os"
	"reflect"
	"testing"
)

// TestFieldsCount verifies Fields exposes exactly the six editable entries.
func TestFieldsCount(t *testing.T) {
	fs := Fields()
	if len(fs) != 6 {
		t.Fatalf("Fields() returned %d entries, want 6", len(fs))
	}
}

// TestFieldsKeysMatchJSONTags verifies every Field.Key equals the JSON tag of
// the Config field it reads and writes.
func TestFieldsKeysMatchJSONTags(t *testing.T) {
	fs := Fields()
	typ := reflect.TypeOf(Config{})
	for _, f := range fs {
		field, ok := typ.FieldByName(exportedName(f.Key))
		if !ok {
			t.Errorf("Key %q: no matching Config field", f.Key)
			continue
		}
		tag := field.Tag.Get("json")
		if tag != f.Key {
			t.Errorf("Key %q: Config JSON tag is %q", f.Key, tag)
		}
	}
}

// exportedName maps a JSON key back to the exported Config field name.
func exportedName(key string) string {
	switch key {
	case "quietDefaultSec":
		return "QuietDefaultSec"
	case "reminderLimit":
		return "ReminderLimit"
	case "pollIntervalSec":
		return "PollIntervalSec"
	case "queryFailureLimit":
		return "QueryFailureLimit"
	case "pauseGraceSec":
		return "PauseGraceSec"
	case "port":
		return "Port"
	}
	return ""
}

// TestFieldsGetSetRoundTrip verifies each Field's Get/Set are inverse and
// preserve arbitrary values within the declared bounds.
func TestFieldsGetSetRoundTrip(t *testing.T) {
	fs := Fields()
	for _, f := range fs {
		v := f.Max
		if f.Min == 0 {
			v = 1
		}
		var c Config
		f.Set(&c, v)
		if got := f.Get(c); got != v {
			t.Errorf("Key %q: Set(%d) then Get() = %d, want %d", f.Key, v, got, v)
		}
	}
}

// TestDefaultsReminderText verifies the default reminder template is non-empty
// and carries the three %d placeholders used by the reminder renderer.
func TestDefaultsReminderText(t *testing.T) {
	d := Defaults()
	if d.ReminderText == "" {
		t.Fatal("Defaults().ReminderText is empty")
	}
	if got := countVerb(d.ReminderText, "%d"); got != 3 {
		t.Errorf("default template has %d %%d placeholders, want 3", got)
	}
}

// TestLoadFromFillsReminderText verifies an on-disk config without the new
// reminderText key is filled with the default on load.
func TestLoadFromFillsReminderText(t *testing.T) {
	dir := t.TempDir()
	path := dir + "/config.json"
	if err := writeTestConfig(path, `{"quietDefaultSec": 60}`); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadFrom(path)
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if cfg.ReminderText != DefaultReminderText {
		t.Errorf("ReminderText = %q, want default", cfg.ReminderText)
	}
	if cfg.QuietDefaultSec != 60 {
		t.Errorf("QuietDefaultSec = %d, want 60 preserved", cfg.QuietDefaultSec)
	}
}

func TestLoadFromPreservesCustomReminderText(t *testing.T) {
	dir := t.TempDir()
	path := dir + "/config.json"
	custom := "custom reminder without placeholders"
	if err := writeTestConfig(path, `{"quietDefaultSec":60,"reminderLimit":7,"pollIntervalSec":30,"queryFailureLimit":3,"pauseGraceSec":300,"port":18799,"reminderText":"`+custom+`"}`); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadFrom(path)
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if cfg.ReminderText != custom {
		t.Errorf("ReminderText = %q, want custom template preserved", cfg.ReminderText)
	}
}

// countVerb returns the number of occurrences of sub in s.
func countVerb(s, sub string) int {
	n := 0
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			n++
		}
	}
	return n
}

// writeTestConfig writes raw JSON to path for test fixtures.
func writeTestConfig(path, raw string) error {
	return os.WriteFile(path, []byte(raw), 0o600)
}
