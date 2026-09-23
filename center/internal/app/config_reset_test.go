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
		ReminderLimit:            d.ReminderLimit + 3,
		ReminderFailSickCount:    d.ReminderFailSickCount,
		PollIntervalSec:          d.PollIntervalSec + 5,
		StopGraceMin:             d.StopGraceMin + 7,
		Port:                     d.Port + 9,
		SessionEyePairTimeoutSec: d.SessionEyePairTimeoutSec + 17,
		EyeDisplayRetentionSec:   d.EyeDisplayRetentionSec + 19,
		ReminderText:             "custom reminder kept",
		ProgressReportText:       "custom progress kept",
		ProgressReportRemindMin:  d.ProgressReportRemindMin + 1,
		AgentMdText:              "custom agentmd text",
		ToolGuideText:            "custom tool guide text",
		AgentMdCheckIntervalMin:  d.AgentMdCheckIntervalMin + 1,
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

func TestConfigReset_fieldsRestoresNumericKeepsReminder(t *testing.T) {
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
	want, err := config.DefaultsFrom(filepath.Dir(filepath.Dir(path)))
	if err != nil {
		t.Fatal(err)
	}
	want.ReminderText = cfg.ReminderText
	want.ProgressReportText = cfg.ProgressReportText
	want.AgentMdText = cfg.AgentMdText
	want.ToolGuideText = cfg.ToolGuideText
	// 这 4 个已改成画布常量节点驱动（不再是可编辑全局变量）："fields" 重置
	// 不再触碰它们，保留自定义值。
	want.QuietDefaultMin = cfg.QuietDefaultMin
	want.ReminderLimit = cfg.ReminderLimit
	want.StopGraceMin = cfg.StopGraceMin
	want.ProgressReportRemindMin = cfg.ProgressReportRemindMin
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("after fields reset = %+v, want defaults with ReminderText %q kept", got, want.ReminderText)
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
