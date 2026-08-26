package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/woohahahaaa/wogo/central/internal/activitylog"
	"github.com/woohahahaaa/wogo/central/internal/runtime"
)

func TestEventLogClear_removes_only_target_and_preserves_next_id(t *testing.T) {
	// Given
	log := NewEventLog()
	log.Record(ActivityRecord{SessionID: "target", Origin: ActivityOriginSession, Action: ActivityActionUserInputText, Result: ActivityResultNone, Detail: "first", Snapshot: ActivitySnapshot{State: "running"}})
	log.Record(ActivityRecord{SessionID: "other", Origin: ActivityOriginSession, Action: ActivityActionAgentOutputText, Result: ActivityResultNone, Detail: "second", Snapshot: ActivitySnapshot{State: "running"}})

	// When
	log.Clear("target")
	log.Record(ActivityRecord{SessionID: "target", Origin: ActivityOriginSession, Action: ActivityActionUserInputCommand, Result: ActivityResultNone, Detail: "third", Snapshot: ActivitySnapshot{State: "paused"}})

	// Then
	target := log.Entries("target")
	if len(target) != 1 || target[0].ID != 3 {
		t.Fatalf("target entries = %#v; want one entry with global ID 3", target)
	}
	other := log.Entries("other")
	if len(other) != 1 || other[0].ID != 2 {
		t.Fatalf("other entries = %#v; want preserved entry with ID 2", other)
	}
}

func TestEventLogRecord_captures_contract_fields_and_snapshot(t *testing.T) {
	// Given
	log := NewEventLog()
	record := ActivityRecord{
		SessionID: "S1",
		Origin:    ActivityOriginCentral,
		Action:    ActivityActionSendReminding,
		Result:    ActivityResultSuccess,
		Detail:    "count=1 limit=5",
		Snapshot:  ActivitySnapshot{State: "reminding", ReminderCount: 1, ReminderLimit: 5},
	}

	// When
	log.Record(record)

	// Then
	entries := log.Entries("S1")
	if len(entries) != 1 {
		t.Fatalf("entries = %#v; want one entry", entries)
	}
	got := entries[0]
	if got.Timestamp <= 0 || got.Origin != record.Origin || got.Action != record.Action || got.Result != record.Result || got.Detail != record.Detail || got.Snapshot != record.Snapshot {
		t.Fatalf("entry = %#v; want contract record %#v", got, record)
	}
}

func TestSessionTestLogHandler_get_returns_entries(t *testing.T) {
	// Given
	log := NewEventLog()
	log.Record(ActivityRecord{SessionID: "S1", Origin: ActivityOriginSession, Action: ActivityActionUserInputText, Result: ActivityResultNone, Detail: "hello", Snapshot: ActivitySnapshot{State: "running"}})
	log.Record(ActivityRecord{SessionID: "S2", Origin: ActivityOriginCentral, Action: ActivityActionSendReminding, Result: ActivityResultSuccess, Detail: "private", Snapshot: ActivitySnapshot{State: "reminding", ReminderCount: 1, ReminderLimit: 5}})
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/session/test/log?sessionID=S1", nil)

	// When
	sessionTestLogHandler(log).ServeHTTP(recorder, request)

	// Then
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d; want %d", recorder.Code, http.StatusOK)
	}
	var response struct {
		Entries []map[string]any `json:"entries"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(response.Entries) != 1 {
		t.Fatalf("entries = %#v; want one S1 entry", response.Entries)
	}
	entry := response.Entries[0]
	if len(entry) != 6 || entry["id"] != float64(1) || entry["origin"] != "Session" || entry["action"] != "用户输入文字" || entry["result"] != "--" || entry["state"] != "running" {
		t.Fatalf("entry = %#v; want public projection", entry)
	}
	if _, ok := entry["ts"].(float64); !ok {
		t.Fatalf("entry ts = %#v; want JSON number", entry["ts"])
	}
	for _, forbidden := range []string{"timestamp", "detail", "snapshot", "kind", "text"} {
		if _, ok := entry[forbidden]; ok {
			t.Fatalf("entry contains forbidden key %q: %#v", forbidden, entry)
		}
	}
}

func TestSessionTestLogHandler_get_returns_serving_bridge_metadata(t *testing.T) {
	log := NewEventLog()
	log.Record(ActivityRecord{SessionID: "S1", Origin: ActivityOriginCentral, Action: activitylog.ActionServingBridgeClaimed, Result: ActivityResultSuccess, ServingBridge: activitylog.ServingBridgeSnapshot{Agent: "opencode", HostID: "h1", BridgeID: "b1", PID: 42, Location: "lan:10.0.0.2", ConnectionState: "connected", LastTransition: activitylog.ActionServingBridgeClaimed}})
	recorder := httptest.NewRecorder()
	sessionTestLogHandler(log).ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/session/test/log?sessionID=S1", nil))
	var response struct {
		Entries []struct {
			ServingBridge activitylog.ServingBridgeSnapshot `json:"servingBridge"`
		} `json:"entries"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatal(err)
	}
	if response.Entries[0].ServingBridge.BridgeID != "b1" || response.Entries[0].ServingBridge.PID != 42 || response.Entries[0].ServingBridge.Location != "lan:10.0.0.2" {
		t.Fatalf("serving bridge = %#v", response.Entries[0].ServingBridge)
	}
}

func TestSessionTestLogHandler_get_maps_every_public_constant(t *testing.T) {
	// Given
	log := NewEventLog()
	actions := []struct {
		raw  string
		want string
	}{
		{activitylog.ActionSystemInformation, "Session 系统信息"},
		{activitylog.ActionUserInputText, "用户输入文字"},
		{activitylog.ActionUserInputCommand, "用户输入命令"},
		{activitylog.ActionAgentOutputText, "Agent 输出文字"},
		{activitylog.ActionAgentToolCall, "Agent 调用工具"},
		{activitylog.ActionQueryStatus, "Central 查询 Session 状态"},
		{activitylog.ActionTimeoutNoActivity, "发现 Session 超时无动作"},
		{activitylog.ActionSubsessionRunning, "发现 sub session running"},
		{activitylog.ActionSubsessionFinished, "发现 sub session finished"},
		{activitylog.ActionSendReminding, "Central 向 Session 发送提醒请求"},
		{activitylog.ActionSendRemindingMax, "Central 向 Session 发送提醒请求（达到最大次数）"},
		{activitylog.ActionSendAbort, "Central 向 Session 发送终止请求"},
		{activitylog.ActionRemindReceipt, "Central 收到 Bridge 提醒执行回执"},
		{activitylog.ActionAbortReceipt, "Central 收到 Bridge 终止执行回执"},
	}
	results := []struct {
		raw  string
		want string
	}{
		{activitylog.ResultNone, "--"},
		{activitylog.ResultSuccess, "成功"},
		{activitylog.ResultFailure, "失败"},
		{activitylog.ResultTimeout, "超时"},
		{activitylog.ResultNotFound, "找不到"},
	}
	for i, action := range actions {
		log.Record(ActivityRecord{SessionID: "constants", Origin: activitylog.OriginSession, Action: action.raw, Result: results[i%len(results)].raw, Snapshot: ActivitySnapshot{State: "running"}})
	}
	recorder := httptest.NewRecorder()

	// When
	sessionTestLogHandler(log).ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/session/test/log?sessionID=constants", nil))

	// Then
	var response struct {
		Entries []map[string]any `json:"entries"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(response.Entries) != len(actions) {
		t.Fatalf("entries = %d; want %d", len(response.Entries), len(actions))
	}
	for i, entry := range response.Entries {
		if entry["action"] != actions[i].want || entry["result"] != results[i%len(results)].want || entry["origin"] != "Session" {
			t.Fatalf("entry %d = %#v; want mapped constants", i, entry)
		}
	}
}

func TestSessionTestLogHandler_get_formats_reminding_state(t *testing.T) {
	// Given
	log := NewEventLog()
	log.Record(ActivityRecord{SessionID: "reminding", Origin: activitylog.OriginCentral, Action: activitylog.ActionSendReminding, Result: activitylog.ResultSuccess, Snapshot: ActivitySnapshot{State: "reminding", ReminderCount: 2, ReminderLimit: 5}})
	recorder := httptest.NewRecorder()

	// When
	sessionTestLogHandler(log).ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/session/test/log?sessionID=reminding", nil))

	// Then
	var response struct {
		Entries []map[string]any `json:"entries"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(response.Entries) != 1 || response.Entries[0]["state"] != "reminding 2/5" || response.Entries[0]["origin"] != "Central" {
		t.Fatalf("entries = %#v; want public reminding state", response.Entries)
	}
}

func TestSessionTestLogHandler_delete_clears_session(t *testing.T) {
	// Given
	log := NewEventLog()
	log.Record(ActivityRecord{SessionID: "S1", Origin: ActivityOriginSession, Action: ActivityActionUserInputText, Result: ActivityResultNone, Detail: "hello", Snapshot: ActivitySnapshot{State: "running"}})
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/session/test/log?sessionID=S1", nil)

	// When
	sessionTestLogHandler(log).ServeHTTP(recorder, request)

	// Then
	if recorder.Code != http.StatusOK || recorder.Body.String() != "{\"ok\":true}\n" {
		t.Fatalf("response = %d %q; want 200 ok JSON", recorder.Code, recorder.Body.String())
	}
	if entries := log.Entries("S1"); len(entries) != 0 {
		t.Fatalf("entries = %#v; want empty", entries)
	}
}

func TestSessionTestLogHandler_delete_rejects_missing_session_id(t *testing.T) {
	// Given
	log := NewEventLog()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/session/test/log", nil)

	// When
	sessionTestLogHandler(log).ServeHTTP(recorder, request)

	// Then
	assertJSONError(t, recorder, http.StatusBadRequest, "sessionID required")
}

func TestSessionTestLogHandler_rejects_unsupported_method(t *testing.T) {
	// Given
	log := NewEventLog()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/session/test/log?sessionID=S1", nil)

	// When
	sessionTestLogHandler(log).ServeHTTP(recorder, request)

	// Then
	assertJSONError(t, recorder, http.StatusMethodNotAllowed, "method not allowed")
}

func assertJSONError(t *testing.T, recorder *httptest.ResponseRecorder, status int, message string) {
	t.Helper()
	if recorder.Code != status {
		t.Fatalf("status = %d; want %d", recorder.Code, status)
	}
	var response struct {
		OK      bool   `json:"ok"`
		Message string `json:"message"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if response.OK || response.Message != message {
		t.Fatalf("response = %#v; want ok=false message=%q", response, message)
	}
}

func TestRuntimeLogHandler_get_returns_entries(t *testing.T) {
	store := runtime.New(filepath.Join(t.TempDir(), "log.json"))
	store.Add("opencode", "S1", "poll", "ok")
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/runtime/log", nil)

	runtimeLogHandler(store).ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d; want %d", recorder.Code, http.StatusOK)
	}
	var response struct {
		Entries []runtime.Entry `json:"entries"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(response.Entries) != 1 || response.Entries[0].Kind != "poll" || response.Entries[0].SID != "S1" {
		t.Fatalf("entries = %#v; want one poll entry for S1", response.Entries)
	}
}

func TestRuntimeLogHandler_delete_clears_file(t *testing.T) {
	path := filepath.Join(t.TempDir(), "log.json")
	store := runtime.New(path)
	store.Add("opencode", "S1", "poll", "ok")
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/runtime/log", nil)

	runtimeLogHandler(store).ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK || recorder.Body.String() != "{\"ok\":true}\n" {
		t.Fatalf("response = %d %q; want 200 ok JSON", recorder.Code, recorder.Body.String())
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("backing file still exists after DELETE: %v", err)
	}
	if entries := store.List(); len(entries) != 0 {
		t.Fatalf("entries = %#v; want empty", entries)
	}
}

func TestRuntimeLogHandler_rejects_unsupported_method(t *testing.T) {
	store := runtime.New(filepath.Join(t.TempDir(), "log.json"))
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/runtime/log", nil)

	runtimeLogHandler(store).ServeHTTP(recorder, request)

	assertJSONError(t, recorder, http.StatusMethodNotAllowed, "method not allowed")
}
