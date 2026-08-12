package config

import (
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
