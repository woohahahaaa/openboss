package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestFieldsCount(t *testing.T) {
	fs := Fields()
	if len(fs) != 0 {
		t.Fatalf("Fields() returned %d entries, want 0 (all built-in)", len(fs))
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
	if got := countVerb(d.ReminderText, "%quietSeconds"); got != 1 {
		t.Errorf("default template has %d %%quietSeconds placeholders, want 1", got)
	}
	if got := countVerb(d.ReminderText, "%reminderedCount"); got != 1 {
		t.Errorf("default template has %d %%reminderedCount placeholders, want 1", got)
	}
	if got := countVerb(d.ReminderText, "%reminderLimit"); got != 1 {
		t.Errorf("default template has %d %%reminderLimit placeholders, want 1", got)
	}
}

// TestDefaultsMergedReminderText verifies the merged (quiet + progress) body
// is non-empty and carries both placeholder sets, so one template reads
// correctly whichever reminder channel renders it.
func TestDefaultsMergedReminderText(t *testing.T) {
	d, err := DefaultsFrom(t.TempDir())
	if err != nil {
		t.Fatalf("DefaultsFrom: %v", err)
	}
	if d.MergedReminderText == "" {
		t.Fatal("Defaults().MergedReminderText is empty")
	}
	for _, ph := range []string{
		"%quietSeconds", "%reminderedCount", "%reminderLimit",
		"%progressReportedAgo", "%currentTime",
	} {
		if got := countVerb(d.MergedReminderText, ph); got != 1 {
			t.Errorf("merged template has %d %s placeholders, want 1", got, ph)
		}
	}
}

// TestLoadFromFillsReminderText verifies an on-disk config without the new
// reminderText key is filled with the default on load. HOME is redirected to a
// temp dir with a seeded auto-prompt body so the expectation does not depend on
// the developer's real ~/.openboss state (whose on-disk copy intentionally
// outlives embedded-default updates).
func TestLoadFromFillsReminderText(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	seed := filepath.Join(home, ".openboss", "auto-prompt", "reminder.md")
	if err := os.MkdirAll(filepath.Dir(seed), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(seed, []byte("seeded default reminder"), 0o644); err != nil {
		t.Fatal(err)
	}

	dir := t.TempDir()
	path := dir + "/config.json"
	if err := writeTestConfig(path, `{"quietDefaultMin": 1}`); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadFrom(path)
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if cfg.ReminderText != "seeded default reminder" {
		t.Errorf("ReminderText = %q, want the default read from the state dir", cfg.ReminderText)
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

// TestDefaultProgressReportRemindMin pins the shipped progress-reminder
// interval. The number is user-visible (the prompt text tells the agent how
// long it has been quiet), so a change here must be a deliberate one.
func TestDefaultProgressReportRemindMin(t *testing.T) {
	if DefaultProgressReportRemindMin != 20 {
		t.Fatalf("DefaultProgressReportRemindMin = %d, want 20", DefaultProgressReportRemindMin)
	}
	d, err := DefaultsFrom(t.TempDir())
	if err != nil {
		t.Fatalf("DefaultsFrom: %v", err)
	}
	if d.ProgressReportRemindMin != DefaultProgressReportRemindMin {
		t.Fatalf("Defaults().ProgressReportRemindMin = %d, want the default %d",
			d.ProgressReportRemindMin, DefaultProgressReportRemindMin)
	}
}

// TestStateListDefaults pins the shipped 状态清单 defaults: they are the
// documented values, already in normalized form, and non-empty.
func TestStateListDefaults(t *testing.T) {
	d, err := DefaultsFrom(t.TempDir())
	if err != nil {
		t.Fatalf("DefaultsFrom: %v", err)
	}
	for _, tc := range []struct {
		name string
		got  string
		want string
	}{
		{"progressDisplayStates", d.ProgressDisplayStates, DefaultProgressDisplayStates},
		{"quietCountdownHiddenStates", d.QuietCountdownHiddenStates, DefaultQuietCountdownHiddenStates},
		{"abnormalStates", d.AbnormalStates, DefaultAbnormalStates},
		{"errorStates", d.ErrorStates, DefaultErrorStates},
	} {
		if tc.got != tc.want {
			t.Errorf("%s = %q, want %q", tc.name, tc.got, tc.want)
		}
		if tc.got == "" {
			t.Errorf("%s default is empty; the shipped default must name states", tc.name)
		}
		if n := NormalizeStateList(tc.got); n != tc.got {
			t.Errorf("%s default %q is not normalized (%q)", tc.name, tc.got, n)
		}
	}
}

// TestStateListRoundTrip verifies custom lists survive SaveTo → LoadFrom.
func TestStateListRoundTrip(t *testing.T) {
	path := t.TempDir() + "/config.json"
	c := mustDefaults(t)
	c.ProgressDisplayStates = "working;subsession_working;custom_state"
	c.QuietCountdownHiddenStates = "stopped"
	c.AbnormalStates = "sick;remind_failed"
	c.ErrorStates = "system_error;error;query_failed"
	if err := SaveTo(path, c); err != nil {
		t.Fatal(err)
	}
	got, err := LoadFrom(path)
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if got.ProgressDisplayStates != c.ProgressDisplayStates {
		t.Errorf("ProgressDisplayStates = %q, want %q", got.ProgressDisplayStates, c.ProgressDisplayStates)
	}
	if got.QuietCountdownHiddenStates != c.QuietCountdownHiddenStates {
		t.Errorf("QuietCountdownHiddenStates = %q, want %q", got.QuietCountdownHiddenStates, c.QuietCountdownHiddenStates)
	}
	if got.AbnormalStates != c.AbnormalStates {
		t.Errorf("AbnormalStates = %q, want %q", got.AbnormalStates, c.AbnormalStates)
	}
	if got.ErrorStates != c.ErrorStates {
		t.Errorf("ErrorStates = %q, want %q", got.ErrorStates, c.ErrorStates)
	}
}

// TestStateListExplicitEmptySurvivesRoundTrip is the empty-list contract: an
// empty list means "no state matches" and must NOT be read back as the source
// default. This is why the on-disk overrides use pointers.
func TestStateListExplicitEmptySurvivesRoundTrip(t *testing.T) {
	path := t.TempDir() + "/config.json"
	c := mustDefaults(t)
	c.ProgressDisplayStates = ""
	c.QuietCountdownHiddenStates = ""
	c.AbnormalStates = ""
	c.ErrorStates = ""
	if err := SaveTo(path, c); err != nil {
		t.Fatal(err)
	}
	got, err := LoadFrom(path)
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if got.ProgressDisplayStates != "" || got.QuietCountdownHiddenStates != "" ||
		got.AbnormalStates != "" || got.ErrorStates != "" {
		t.Fatalf("explicit empty lists came back as progress=%q quiet=%q abnormal=%q error=%q",
			got.ProgressDisplayStates, got.QuietCountdownHiddenStates, got.AbnormalStates, got.ErrorStates)
	}
}

// TestStateListOmittedFromDiskWhenDefault verifies the four keys stay off the
// config file while they equal the source default — including a hand-typed
// value that only differs in spacing or duplicates.
func TestStateListOmittedFromDiskWhenDefault(t *testing.T) {
	path := t.TempDir() + "/config.json"
	c := mustDefaults(t)
	if err := SaveTo(path, c); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"progressDisplayStates", "quietCountdownHiddenStates", "abnormalStates", "errorStates"} {
		if strings.Contains(string(raw), `"`+k+`"`) {
			t.Errorf("on-disk file should not contain untouched default key %q", k)
		}
	}

	// Same values, hand-typed spacing/duplicates: NormalizeStateList makes them
	// equal to the default, so they are still omitted.
	path2 := t.TempDir() + "/config.json"
	c2 := mustDefaults(t)
	c2.ProgressDisplayStates = " working ; subsession_working ; working "
	if err := SaveTo(path2, c2); err != nil {
		t.Fatal(err)
	}
	raw2, err := os.ReadFile(path2)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw2), `"progressDisplayStates"`) {
		t.Errorf("spacing/duplicate-only difference must not be persisted: %s", raw2)
	}
}

// TestStateListNormalizedOnLoad verifies a hand-edited config file with stray
// spaces, blank segments and duplicates loads as the canonical list.
func TestStateListNormalizedOnLoad(t *testing.T) {
	path := t.TempDir() + "/config.json"
	if err := writeTestConfig(path, `{"progressDisplayStates":" working ;; subsession_working ","abnormalStates":"","errorStates":"sick;sick;stopped"}`); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadFrom(path)
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if cfg.ProgressDisplayStates != "working;subsession_working" {
		t.Errorf("ProgressDisplayStates = %q, want %q", cfg.ProgressDisplayStates, "working;subsession_working")
	}
	if cfg.AbnormalStates != "" {
		t.Errorf("AbnormalStates = %q, want empty (explicit empty list)", cfg.AbnormalStates)
	}
	if cfg.ErrorStates != "sick;stopped" {
		t.Errorf("ErrorStates = %q, want %q", cfg.ErrorStates, "sick;stopped")
	}
	// A key that is absent from the file still falls through to the default.
	if cfg.QuietCountdownHiddenStates != DefaultQuietCountdownHiddenStates {
		t.Errorf("QuietCountdownHiddenStates = %q, want the default", cfg.QuietCountdownHiddenStates)
	}
}

func TestNormalizeStateList(t *testing.T) {
	for _, tc := range []struct {
		in   string
		want string
	}{
		{"", ""},
		{"  ;  ", ""},
		{"working", "working"},
		{" working ; subsession_working ", "working;subsession_working"},
		{"a;;b;a;b", "a;b"},
		{"subsession_working;working", "subsession_working;working"},
	} {
		if got := NormalizeStateList(tc.in); got != tc.want {
			t.Errorf("NormalizeStateList(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestValidateStateList(t *testing.T) {
	for _, ok := range []string{
		"",
		";",
		"working",
		"working;subsession_working",
		"system_error;remind-failed;v1.2;parent_archived",
		DefaultQuietCountdownHiddenStates,
	} {
		if err := ValidateStateList(ok); err != nil {
			t.Errorf("ValidateStateList(%q) = %v, want nil", ok, err)
		}
	}
	for _, bad := range []string{
		"working session",
		"working,subsession_working",
		"working;sub session",
		"状态",
		"working;%bad",
	} {
		if err := ValidateStateList(bad); err == nil {
			t.Errorf("ValidateStateList(%q) = nil, want an error", bad)
		}
	}
	// A trailing/leading separator only produces blank segments: still valid.
	if err := ValidateStateList("working;subsession_working;"); err != nil {
		t.Errorf("trailing separator must be accepted, got %v", err)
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
