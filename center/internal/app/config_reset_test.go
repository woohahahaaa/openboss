package app

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/config"
	"github.com/woohahahaaa/wogo/center/internal/wsserver"
)

// resetTestServer returns an httptest server with POST /api/config/reset
// wired to the config file at path.
func resetTestServer(t *testing.T, path string) *httptest.Server {
	t.Helper()
	ws := wsserver.New(wsserver.Config{})
	registerConfigResetHandler(ws, path, nil)
	srv := httptest.NewServer(ws.Handler())
	t.Cleanup(srv.Close)
	return srv
}

// resetTestPath returns a config path laid out like the real
// `~/.openboss/config.json`, because resetConfigTo's defaults() only accepts
// config paths that live under a `.openboss` directory (homeFromConfigPath).
func resetTestPath(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".openboss"), 0o755); err != nil {
		t.Fatal(err)
	}
	return filepath.Join(home, ".openboss", "config.json")
}

// postReset posts raw JSON to /api/config/reset and returns the response.
func postReset(t *testing.T, srv *httptest.Server, body string) *http.Response {
	t.Helper()
	res, err := http.Post(srv.URL+"/api/config/reset", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { res.Body.Close() })
	return res
}

// decodeResetResponse decodes the {ok,message} body of a reset response.
func decodeResetResponse(t *testing.T, res *http.Response) (ok bool, message string) {
	t.Helper()
	var body struct {
		OK      bool   `json:"ok"`
		Message string `json:"message"`
	}
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	return body.OK, body.Message
}

// customConfig returns a Config whose value differs from the defaults on
// every numeric field and whose reminder text is a distinctive custom string,
// so tests can prove exactly which subset a reset scope touched.
func customConfig() config.Config {
	d, err := config.Defaults()
	if err != nil {
		panic(err)
	}
	return config.Config{
		QuietDefaultMin:          d.QuietDefaultMin + 1,
		StopGraceMin:             d.StopGraceMin + 7,
		Port:                     d.Port + 9,
		SessionEyePairTimeoutSec: d.SessionEyePairTimeoutSec + 17,
		EyeDisplayRetentionSec:   d.EyeDisplayRetentionSec + 19,
		ReminderText:             "custom reminder kept",
		ProgressReportText:       "custom progress kept",
		MergedReminderText:       "custom merged kept",
		ProgressReportRemindMin:  d.ProgressReportRemindMin + 1,
		AgentMdText:              "custom agentmd text",
		ToolGuideText:            "custom tool guide text",
	}
}

// TestConfigReset_allScopeRestoresDefaults covers both the explicit "all"
// scope and the missing-scope default (empty body): the whole config file
// must equal config.Defaults() afterwards and the response must be 200
// {"ok":true}.
func TestConfigReset_allScopeRestoresDefaults(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
	}{{"explicit", `{"scope":"all"}`}, {"missing scope defaults to all", `{}`}} {
		t.Run(tc.name, func(t *testing.T) {
			path := resetTestPath(t)
			if err := config.SaveTo(path, customConfig()); err != nil {
				t.Fatal(err)
			}
			srv := resetTestServer(t, path)

			// Given: a fully customized config. When: reset with body
			// tc.body. Then: 200 {"ok":true} and the file equals defaults.
			res := postReset(t, srv, tc.body)
			if res.StatusCode != http.StatusOK {
				t.Fatalf("status = %d, want 200", res.StatusCode)
			}
			if ok, _ := decodeResetResponse(t, res); !ok {
				t.Fatal("response ok must be true")
			}
			got, err := config.LoadFrom(path)
			if err != nil {
				t.Fatal(err)
			}
			if want, werr := config.DefaultsFrom(filepath.Dir(filepath.Dir(path))); werr != nil {
				t.Fatal(werr)
			} else if !reflect.DeepEqual(got, want) {
				t.Fatalf("after reset = %+v, want defaults %+v", got, want)
			}
		})
	}
}

// TestConfigReset_fieldsScopeIsNoOp covers scope "fields" after every global
// variable became built-in: the scope still answers 200 but rewrites nothing.
func TestConfigReset_fieldsScopeIsNoOp(t *testing.T) {
	cfg := customConfig()
	path := resetTestPath(t)
	if err := config.SaveTo(path, cfg); err != nil {
		t.Fatal(err)
	}
	srv := resetTestServer(t, path)

	// Given: a fully customized config including a custom reminder. When:
	// reset with scope "fields". Then: every numeric field returns to its
	// default while ReminderText keeps the custom value.
	res := postReset(t, srv, `{"scope":"fields"}`)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", res.StatusCode)
	}
	if ok, _ := decodeResetResponse(t, res); !ok {
		t.Fatal("response ok must be true")
	}
	got, err := config.LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	// Fields() is empty now (every global variable is built-in), so the
	// "fields" scope is a no-op and the whole custom config survives.
	if !reflect.DeepEqual(got, cfg) {
		t.Fatalf("after fields reset = %+v, want the untouched config %+v", got, cfg)
	}
}

func TestConfigReset_promptRestoresReminderKeepsNumeric(t *testing.T) {
	cfg := customConfig()
	path := resetTestPath(t)
	if err := config.SaveTo(path, cfg); err != nil {
		t.Fatal(err)
	}
	srv := resetTestServer(t, path)

	// Given: a fully customized config. When: reset with scope "prompt".
	// Then: ReminderText returns to the default while every numeric field
	// keeps its custom value.
	res := postReset(t, srv, `{"scope":"prompt"}`)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", res.StatusCode)
	}
	if ok, _ := decodeResetResponse(t, res); !ok {
		t.Fatal("response ok must be true")
	}
	got, err := config.LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	want := cfg
	wdef, err := config.DefaultsFrom(filepath.Dir(filepath.Dir(path)))
	if err != nil {
		t.Fatal(err)
	}
	want.ReminderText = wdef.ReminderText
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("after prompt reset = %+v, want custom with default ReminderText", got)
	}
}

// TestConfigReset_progressRestoresProgressKeepsReminder covers scope
// "progress": ProgressReportText returns to the default while the reminder
// template and every numeric field keep their custom values.
func TestConfigReset_progressRestoresProgressKeepsReminder(t *testing.T) {
	cfg := customConfig()
	// resetConfigTo resolves the auto-prompt folder from the home derived of
	// the config path, which must live under `~/.openboss/` for homeFromConfigPath
	// to accept it — mirror the real layout in the temp dir.
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".openboss"), 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(home, ".openboss", "config.json")
	if err := config.SaveTo(path, cfg); err != nil {
		t.Fatal(err)
	}
	srv := resetTestServer(t, path)

	res := postReset(t, srv, `{"scope":"progress"}`)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", res.StatusCode)
	}
	if ok, _ := decodeResetResponse(t, res); !ok {
		t.Fatal("response ok must be true")
	}
	got, err := config.LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	want := cfg
	pdef, err := config.DefaultsFrom(filepath.Dir(filepath.Dir(path)))
	if err != nil {
		t.Fatal(err)
	}
	want.ProgressReportText = pdef.ProgressReportText
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("after progress reset = %+v, want custom with default ProgressReportText", got)
	}
}

// TestConfigReset_mergedRestoresMergedKeepsOthers covers scope "merged":
// MergedReminderText returns to the default while the two reminder bodies it
// merges keep their custom values.
func TestConfigReset_mergedRestoresMergedKeepsOthers(t *testing.T) {
	cfg := customConfig()
	// Same layout requirement as the progress scope: the auto-prompt folder
	// is derived from the home above the config file.
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".openboss"), 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(home, ".openboss", "config.json")
	if err := config.SaveTo(path, cfg); err != nil {
		t.Fatal(err)
	}
	srv := resetTestServer(t, path)

	res := postReset(t, srv, `{"scope":"merged"}`)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", res.StatusCode)
	}
	if ok, _ := decodeResetResponse(t, res); !ok {
		t.Fatal("response ok must be true")
	}
	got, err := config.LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	want := cfg
	mdef, err := config.DefaultsFrom(filepath.Dir(filepath.Dir(path)))
	if err != nil {
		t.Fatal(err)
	}
	want.MergedReminderText = mdef.MergedReminderText
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("after merged reset = %+v, want custom with default MergedReminderText", got)
	}
}

// TestConfigReset_promptRestoresReleaseDefault 断言「恢复默认」恢复的是
// release 内置文案：磁盘上那份旧 override 被删除、config.json 不留覆盖、
// 数字字段保持自定义值。老安装机点一次即可对齐新默认。
func TestConfigReset_promptRestoresReleaseDefault(t *testing.T) {
	home := t.TempDir()
	// config.Defaults() resolves the state dir from HOME, so point it at the
	// temp home — otherwise LoadFrom would read the developer's real
	// ~/.openboss and the stale override would never be seen.
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	pdir := filepath.Join(home, ".openboss", "auto-prompt")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(home, ".openboss", "config.json")
	override := filepath.Join(pdir, "reminder.md")
	if err := os.WriteFile(override, []byte("stale default reminder"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := config.SaveTo(path, config.Config{QuietDefaultMin: 1}); err != nil {
		t.Fatal(err)
	}
	before, err := config.LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	if before.ReminderText != "stale default reminder" {
		t.Fatalf("precondition: ReminderText = %q, want the stale override", before.ReminderText)
	}
	srv := resetTestServer(t, path)

	res := postReset(t, srv, `{"scope":"prompt"}`)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", res.StatusCode)
	}
	if ok, _ := decodeResetResponse(t, res); !ok {
		t.Fatal("response ok must be true")
	}
	if _, err := os.Stat(override); !os.IsNotExist(err) {
		t.Fatalf("stale override must be removed, stat err = %v", err)
	}
	got, err := config.LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	if got.ReminderText != config.EmbeddedReminderText() {
		t.Fatalf("ReminderText = %q, want the embedded release default", got.ReminderText)
	}
	if got.QuietDefaultMin != 1 {
		t.Fatalf("QuietDefaultMin = %d, want the custom value kept", got.QuietDefaultMin)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "reminderText") {
		t.Fatalf("config.json must not pin reminderText after reset: %s", raw)
	}
}

// TestConfigReset_allDropsAllPromptOverrides 断言 all 会把 auto-prompt
// override 全部清掉，每份文案都回到 release 内置版本。
func TestConfigReset_allDropsAllPromptOverrides(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	pdir := filepath.Join(home, ".openboss", "auto-prompt")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(home, ".openboss", "config.json")
	for _, name := range []string{"reminder.md", "progress.md", "merged.md", "agentmd.md", "toolguide.md"} {
		if err := os.WriteFile(filepath.Join(pdir, name), []byte("stale "+name), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := config.SaveTo(path, config.Config{QuietDefaultMin: 1}); err != nil {
		t.Fatal(err)
	}
	srv := resetTestServer(t, path)

	res := postReset(t, srv, `{"scope":"all"}`)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", res.StatusCode)
	}
	entries, err := os.ReadDir(pdir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("all prompt overrides must be removed, got %v", entries)
	}
	got, err := config.LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	if got.ReminderText != config.EmbeddedReminderText() ||
		got.ProgressReportText != config.EmbeddedProgressReportText() ||
		got.MergedReminderText != config.EmbeddedMergedReminderText() ||
		got.AgentMdText != config.EmbeddedAgentMdText() ||
		got.ToolGuideText != config.EmbeddedToolGuideText() {
		t.Fatal("all scopes must restore the embedded prompt bodies")
	}
}

func TestConfigReset_unknownScopeRejected(t *testing.T) {
	path := resetTestPath(t)
	if err := config.SaveTo(path, customConfig()); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	srv := resetTestServer(t, path)

	// Given: a config file. When: reset with an unknown scope. Then: 400 with
	// {ok:false,message} and the file is left untouched.
	res := postReset(t, srv, `{"scope":"bogus"}`)
	if res.StatusCode != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", res.StatusCode)
	}
	if ok, message := decodeResetResponse(t, res); ok || !strings.Contains(message, "unknown scope") {
		t.Fatalf("body = ok:%v message:%q, want ok:false with unknown-scope message", ok, message)
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(before, after) {
		t.Fatal("config file must be untouched after an unknown scope")
	}
}

func TestConfigReset_saveFailureReturns500(t *testing.T) {
	// Given: the reset target is an existing directory, so the atomic rename
	// in config.SaveTo fails. When: reset with scope "all". Then: 500 with
	// {ok:false,message}.
	srv := resetTestServer(t, t.TempDir())
	res := postReset(t, srv, `{"scope":"all"}`)
	if res.StatusCode != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", res.StatusCode)
	}
	if ok, message := decodeResetResponse(t, res); ok || message == "" {
		t.Fatalf("body = ok:%v message:%q, want ok:false with a message", ok, message)
	}
}

func TestConfigReset_methodAndBodyValidation(t *testing.T) {
	path := resetTestPath(t)
	if err := config.SaveTo(path, customConfig()); err != nil {
		t.Fatal(err)
	}
	srv := resetTestServer(t, path)

	// GET is not part of the contract; reject it with 405.
	res, err := http.Get(srv.URL + "/api/config/reset")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("GET status = %d, want 405", res.StatusCode)
	}

	// Malformed JSON body is a 400 with {ok:false}.
	res = postReset(t, srv, `{"scope":`)
	if res.StatusCode != http.StatusBadRequest {
		t.Fatalf("bad body status = %d, want 400", res.StatusCode)
	}
	if ok, _ := decodeResetResponse(t, res); ok {
		t.Fatal("bad body must report ok:false")
	}
}
