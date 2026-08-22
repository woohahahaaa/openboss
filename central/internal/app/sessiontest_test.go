package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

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
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/session/test/log?sessionID=S1", nil)

	// When
	sessionTestLogHandler(log).ServeHTTP(recorder, request)

	// Then
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d; want %d", recorder.Code, http.StatusOK)
	}
	var response struct {
		Entries []EventEntry `json:"entries"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(response.Entries) != 1 || response.Entries[0].Detail != "hello" {
		t.Fatalf("entries = %#v; want hello event", response.Entries)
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
