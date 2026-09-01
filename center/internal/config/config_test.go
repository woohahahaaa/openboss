package config

import (
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
)

func TestFieldsCount(t *testing.T) {
	fs := Fields()
	if len(fs) != 12 {
		t.Fatalf("Fields() returned %d entries, want 12", len(fs))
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
	case "quietDefaultMin":
		return "QuietDefaultMin"
	case "reminderLimit":
		return "ReminderLimit"
	case "reminderFailSickCount":
		return "ReminderFailSickCount"
	case "pollIntervalSec":
		return "PollIntervalSec"
	case "pollConcurrency":
		return "PollConcurrency"
	case "pollBatchIntervalMs":
		return "PollBatchIntervalMs"
	case "sessionEyePairTimeoutSec":
		return "SessionEyePairTimeoutSec"
	case "eyeDisplayRetentionSec":
		return "EyeDisplayRetentionSec"
	case "stopGraceMin":
		return "StopGraceMin"
	case "port":
		return "Port"
	case "progressReportRemindMin":
		return "ProgressReportRemindMin"
	case "agentMdCheckIntervalMin":
		return "AgentMdCheckIntervalMin"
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
// and carries the placeholders the reminder renderer recognises.
func TestDefaultsReminderText(t *testing.T) {
	d, err := DefaultsFrom(t.TempDir())
	if err != nil {
		t.Fatalf("DefaultsFrom: %v", err)
	}
	if d.ReminderText == "" {
		t.Fatal("Defaults().ReminderText is empty")
	}
	if got := countVerb(d.ReminderText, "%min"); got != 1 {
		t.Errorf("default template has %d %%min placeholders, want 1", got)
	}
	if got := countVerb(d.ReminderText, "%cnt"); got != 1 {
		t.Errorf("default template has %d %%cnt placeholders, want 1", got)
	}
	if got := countVerb(d.ReminderText, "%max"); got != 1 {
		t.Errorf("default template has %d %%max placeholders, want 1", got)
	}
	if got := countVerb(d.ReminderText, "%abort"); got != 1 {
		t.Errorf("default template has %d %%abort placeholders, want 1", got)
	}
}

// TestLoadFromFillsReminderText verifies an on-disk config without the new
// reminderText key is filled with the default on load.
func TestLoadFromFillsReminderText(t *testing.T) {
	dir := t.TempDir()
	path := dir + "/config.json"
	if err := writeTestConfig(path, `{"quietDefaultMin": 1}`); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadFrom(path)
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if cfg.ReminderText != EmbeddedReminderText() {
		t.Errorf("ReminderText = %q, want default", cfg.ReminderText)
	}
	if cfg.QuietDefaultMin != 1 {
		t.Errorf("QuietDefaultMin = %d, want 1 preserved", cfg.QuietDefaultMin)
	}
}

func TestLoadFromPreservesCustomReminderText(t *testing.T) {
	dir := t.TempDir()
	path := dir + "/config.json"
	custom := "custom reminder without placeholders"
	if err := writeTestConfig(path, `{"quietDefaultMin":1,"reminderLimit":7,"pollIntervalSec":30,"stopGraceMin":300,"port":18799,"reminderText":"`+custom+`"}`); err != nil {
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

// TestLoadFromFillsPollDefaults verifies a config file without the poll
// concurrency/batch-interval keys is filled with the documented defaults on
// load, so the on-disk file always shows the effective values.
func TestLoadFromFillsPollDefaults(t *testing.T) {
	dir := t.TempDir()
	path := dir + "/config.json"
	if err := writeTestConfig(path, `{"quietDefaultMin":1}`); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadFrom(path)
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if cfg.PollConcurrency != DefaultPollConcurrency {
		t.Errorf("PollConcurrency = %d, want default %d", cfg.PollConcurrency, DefaultPollConcurrency)
	}
	if cfg.PollBatchIntervalMs != DefaultPollBatchIntervalMs {
		t.Errorf("PollBatchIntervalMs = %d, want default %d", cfg.PollBatchIntervalMs, DefaultPollBatchIntervalMs)
	}
}

// TestLoadFromMissingFileReturnsDefaults verifies a fresh install with no
// config file returns Defaults() in memory and does not auto-create the file.
func TestLoadFromMissingFileReturnsDefaults(t *testing.T) {
	path := t.TempDir() + "/config.json"
	cfg, err := LoadFrom(path)
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	// LoadFrom's missing-file fallback is Defaults() (real state dir) — the
	// expectation must come from the same source, not a temp dir.
	def, _ := Defaults()
	if !reflect.DeepEqual(cfg, def) {
		t.Fatalf("LoadFrom returned %+v, want Defaults()", cfg)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("LoadFrom auto-created the config file at %q; want no file", path)
	}
}

// TestPairingEnabledRoundTripPersistsPerAgent verifies the per-agent pair-mode
// switch survives save→load and sits at off for unknown agents.
func TestPairingEnabledRoundTripPersistsPerAgent(t *testing.T) {
	path := t.TempDir() + "/config.json"
	cfg := mustDefaults(t)
	cfg.PairingEnabled = map[string]bool{"opencode": true, "workbuddy": false}
	if err := SaveTo(path, cfg); err != nil {
		t.Fatal(err)
	}
	got, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	if !got.PairingEnabledFor("opencode") {
		t.Error("opencode pairing should be enabled after round-trip")
	}
	if got.PairingEnabledFor("workbuddy") {
		t.Error("workbuddy pairing should stay disabled after round-trip")
	}
	if got.PairingEnabledFor("unknown") {
		t.Error("unknown agent pairing must default to off")
	}
}

// TestPairingEnabledDefaultOff verifies default config has pairing disabled
// for every agent.
func TestPairingEnabledDefaultOff(t *testing.T) {
	d := mustDefaults(t)
	if d.PairingEnabledFor("opencode") {
		t.Error("default config must not enable pairing")
	}
	if len(d.PairingEnabled) != 0 {
		t.Errorf("default config pairingEnabled = %v, want empty", d.PairingEnabled)
	}
}

// TestSaveOnlyPersistsOverrides verifies the on-disk file holds only fields
// that differ from Defaults(), not the entire resolved config.
func TestSaveOnlyPersistsOverrides(t *testing.T) {
	path := t.TempDir() + "/config.json"
	custom := mustDefaults(t)
	custom.QuietDefaultMin = 7
	custom.ReminderText = "custom template"
	if err := SaveTo(path, custom); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var o Overrides
	if err := json.Unmarshal(raw, &o); err != nil {
		t.Fatalf("parse on-disk file: %v", err)
	}
	if o.QuietDefaultMin != 7 {
		t.Errorf("on-disk QuietDefaultMin = %d, want 7", o.QuietDefaultMin)
	}
	if o.ReminderText != "custom template" {
		t.Errorf("on-disk ReminderText = %q, want %q", o.ReminderText, "custom template")
	}
	// Untouched defaults must be absent from disk.
	for _, k := range []string{"reminderLimit", "pollIntervalSec", "progressReportText", "agentMdText", "port"} {
		if strings.Contains(string(raw), `"`+k+`"`) {
			t.Errorf("on-disk file should not contain untouched default key %q", k)
		}
	}
}

// TestSaveDefaultsWritesEmptyOverrides verifies saving an unmodified Defaults()
// produces a file that round-trips back to Defaults().
func TestSaveDefaultsWritesEmptyOverrides(t *testing.T) {
	path := t.TempDir() + "/config.json"
	def := mustDefaults(t)
	if err := SaveTo(path, def); err != nil {
		t.Fatal(err)
	}
	got, err := LoadFrom(path)
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if !reflect.DeepEqual(got, def) {
		t.Fatalf("round-trip = %+v, want Defaults()", got)
	}
}

// mustDefaults is a test helper: DefaultsFrom with a fresh tempdir as home
// (no MD files present, so the embedded fallback applies). It fails the
// test on error since the only possible error is os.UserHomeDir failing
// inside Defaults()'s default call path — irrelevant here.
func mustDefaults(t *testing.T) Config {
	t.Helper()
	// Must use Defaults() (real state dir) — SaveTo/LoadFrom compare against
	// the same source, so "untouched default" is defined by it. Using a temp
	// dir here would drift from the real auto-prompt files and break the
	// omit-on-save invariants.
	d, err := Defaults()
	if err != nil {
		t.Fatalf("Defaults: %v", err)
	}
	return d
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
