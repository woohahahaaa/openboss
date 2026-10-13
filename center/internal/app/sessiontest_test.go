package app

// Tests for the unified session log: /api/session/test/log is now a filtered,
// semantically translated read of the shared debug log (sessionlog.go), not a
// per-session activity store.

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/debuglog"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

func newTestDebugLog() *debuglog.Log { return debuglog.New("") }

func TestSessionLogEntries_filters_orders_and_translates(t *testing.T) {
	// Given — flow of debug events for S1 (with S2 + no-session noise) in
	// the order they land on the wire.
	dl := newTestDebugLog()
	dl.Append(debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeUserTextInput, Event: "user_text_input", SessionID: "S1"})
	dl.AppendDecision("opencode", "S1", "poll", "ok")
	dl.Append(debuglog.DebugEvent{Kind: debuglog.KindCommand, Type: debuglog.TypeCmdAbort, Event: "send.abort", SessionID: "S1"})
	dl.Append(debuglog.DebugEvent{Kind: debuglog.KindResult, Type: debuglog.TypeResultOk, Event: "send.abort", Result: debuglog.ResultSuccess, SessionID: "S1"})
	dl.AppendDecision("opencode", "S2", "poll", "ok")
	dl.Append(debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeFrameHeartbeat, Event: "heartbeat"})

	sh := sheet.New(1, nil)
	seedActive(sh, "S1", nil, 1000)
	// 状态列来自画布写入：fixture 显式盖一份画布元组（Go 不再给新行写默认状态）。
	stampCanvasState(sh, "S1", "working", sheet.StateClassActive, "#4cc157")

	// When
	entries := sessionLogEntries(dl, sh, "S1", 5)

	// Then — only S1 events, oldest first, translated, no connection noise.
	want := []struct {
		origin, action, result, state string
	}{
		{"Session", "用户输入文字", "--", "working"},
		{"Center", "Center 查询 Session 状态", "成功", "working"},
		{"Center", "Center 向 Session 发送终止请求", "--", "working"},
		{"Center", "Center 收到 Eye 终止执行回执", "成功", "working"},
	}
	if len(entries) != len(want) {
		t.Fatalf("entries = %#v; want %d", entries, len(want))
	}
	for i, e := range entries {
		if e.Origin != want[i].origin || e.Action != want[i].action || e.Result != want[i].result || e.State != want[i].state {
			t.Fatalf("entry %d = %+v; want %+v", i, e, want[i])
		}
	}
	// IDs come from the debug log (restart-safe) and stay ascending.
	for i := 1; i < len(entries); i++ {
		if entries[i].ID <= entries[i-1].ID {
			t.Fatalf("entry ids not ascending: %+v", entries)
		}
	}
}

func TestSessionLogAction_translate_table(t *testing.T) {
	cases := []struct {
		name     string
		e        debuglog.DebugEvent
		origin   string
		action   string
		okResult bool
	}{
		{"user input", debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeUserTextInput, Event: "user_text_input"}, "Session", "用户输入文字", true},
		{"tool call", debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeAgentToolCall, Event: "agent_tool_call"}, "Session", "Agent 调用工具", true},
		{"abort frame", debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeSessionAbort, Event: "event.abort"}, "Session", "Session 被中断", true},
		{"idle", debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeSessionIdle, Event: "event.idle"}, "Session", "Session 等待输入", true},
		{"deleted", debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeSessionDeleted, Event: "event.deleted"}, "Session", "Session 被删除", true},
		{"command", debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeUserCommand, Event: "user_command"}, "Session", "用户输入命令", true},
		{"boss_stop", debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeToolBossStop, Event: "boss_stop"}, "Session", "调用工具 boss_stop", true},
		{"send message cmd", debuglog.DebugEvent{Kind: debuglog.KindCommand, Type: debuglog.TypeCmdSendMessage, Event: "send.message", SessionID: "S"}, "Center", "Center 向 Session 发送消息", true},
		{"abort cmd", debuglog.DebugEvent{Kind: debuglog.KindCommand, Type: debuglog.TypeCmdAbort, Event: "send.abort", SessionID: "S"}, "Center", "Center 向 Session 发送终止请求", true},
		{"abort receipt", debuglog.DebugEvent{Kind: debuglog.KindResult, Type: debuglog.TypeResultOk, Event: "send.abort", Result: debuglog.ResultSuccess}, "Center", "Center 收到 Eye 终止执行回执", true},
		{"message receipt", debuglog.DebugEvent{Kind: debuglog.KindResult, Type: debuglog.TypeResultOk, Event: "send.message", Result: debuglog.ResultSuccess}, "Center", "Center 收到 Eye 提醒执行回执", true},
		{"delete msg", debuglog.DebugEvent{Kind: debuglog.KindResult, Type: debuglog.TypeResultError, Event: "send.message", Result: debuglog.ResultFailure}, "Center", "Center 命令执行失败", true},
		{"unsupported abort", debuglog.DebugEvent{Kind: debuglog.KindResult, Type: debuglog.TypeResultError, Event: "error", Result: debuglog.ResultFailure, Detail: "命令执行失败：chatgpt: no control-plane API to abort or stop a Codex session（capability.unsupported，命令 send.abort）"}, "Center", "Eye 不支持该命令（unsupported）", true},
		{"session info passive", debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeSessionInfo, Event: "session_info", SessionID: "S"}, "Session", "会话信息更新", true},
		{"poll", debuglog.DebugEvent{Kind: debuglog.KindWatchdog, Type: debuglog.TypeWatchdogPoll, Event: "poll"}, "Center", "Center 查询 Session 状态", true},
		{"enqueue", debuglog.DebugEvent{Kind: debuglog.KindWatchdog, Type: debuglog.TypeWatchdogEnqueue, Event: "enqueue"}, "Center", "进入提醒队列", true},
		{"evict", debuglog.DebugEvent{Kind: debuglog.KindWatchdog, Type: debuglog.TypeWatchdogEvict, Event: "evict"}, "Center", "超时移除会话", true},
		{"remind_sent", debuglog.DebugEvent{Kind: debuglog.KindWatchdog, Type: debuglog.TypeWatchdogRemind, Event: "remind_sent"}, "Center", "Center 向 Session 发送提醒请求", true},
		{"remind_maxed", debuglog.DebugEvent{Kind: debuglog.KindWatchdog, Type: debuglog.TypeWatchdogRemind, Event: "remind_maxed"}, "Center", "提醒达上限，停止提醒", true},
		{"remind_aborted", debuglog.DebugEvent{Kind: debuglog.KindWatchdog, Type: debuglog.TypeWatchdogRemind, Event: "remind_aborted"}, "Center", "Center 向 Session 发送终止请求", true},
		{"progress", debuglog.DebugEvent{Kind: debuglog.KindWatchdog, Type: debuglog.TypeWatchdogProgress, Event: "progress_remind_sent"}, "Center", "进度提醒已发送", true},
		{"subsession working", debuglog.DebugEvent{Kind: debuglog.KindWatchdog, Type: debuglog.TypeSubsessionWorking, Event: "subsession_working"}, "Center", "发现 sub session working", true},
		{"subsession finished", debuglog.DebugEvent{Kind: debuglog.KindWatchdog, Type: debuglog.TypeSubsessionFinished, Event: "subsession_finished"}, "Center", "发现 sub session finished", true},
		{"auto stopped", debuglog.DebugEvent{Kind: debuglog.KindWatchdog, Type: debuglog.TypeAutoStopped, Event: "auto_stopped"}, "Center", "任务进度 100%：自动停止会话", true},
		{"timeout no activity", debuglog.DebugEvent{Kind: debuglog.KindWatchdog, Type: debuglog.TypeTimeoutNoActivity, Event: "timeout_no_activity"}, "Center", "发现 Session 超时无动作", true},
		{"paired claimed", debuglog.DebugEvent{Kind: debuglog.KindWatchdog, Type: debuglog.TypePairedEye, Event: "paired_eye_claimed"}, "Center", "专属 Eye 认领会话", true},
		{"paired route failed", debuglog.DebugEvent{Kind: debuglog.KindWatchdog, Type: debuglog.TypePairedEye, Event: "paired_eye_command_route_failed"}, "Center", "专属 Eye 命令路由失败", true},
		{"activity reset carries the pre-reset elapsed", debuglog.DebugEvent{Kind: debuglog.KindWatchdog, Type: debuglog.TypeActivityReset, Event: "activity_reset", Detail: "无输出时间：2分13秒→0秒（用户输入文字）"}, "Center", "无输出时间：2分13秒→0秒（用户输入文字）", true},
		{"activity reset without detail", debuglog.DebugEvent{Kind: debuglog.KindWatchdog, Type: debuglog.TypeActivityReset, Event: "activity_reset"}, "Center", "无输出时间清零", true},
		{"heartbeat excluded", debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeFrameHeartbeat, Event: "heartbeat"}, "", "", false},
		{"register excluded", debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeFrameRegister, Event: "register"}, "", "", false},
		{"conn open excluded", debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeConnOpen, Event: "conn.open"}, "", "", false},
		{"gate denial excluded", debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeGateDenial, Event: "gate.denial"}, "", "", false},
	}
	for _, tc := range cases {
		origin, action, ok := sessionLogAction(tc.e)
		if ok != tc.okResult {
			t.Errorf("%s: ok = %v, want %v", tc.name, ok, tc.okResult)
			continue
		}
		if !ok {
			continue
		}
		if origin != tc.origin || action != tc.action {
			t.Errorf("%s: (%q, %q), want (%q, %q)", tc.name, origin, action, tc.origin, tc.action)
		}
	}
}

func TestSessionTestLogHandler_get_returns_entries(t *testing.T) {
	// Given
	dl := newTestDebugLog()
	dl.Append(debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeUserTextInput, Event: "user_text_input", SessionID: "S1"})
	dl.Append(debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeUserTextInput, Event: "user_text_input", SessionID: "S2"})
	sh := sheet.New(1, nil)
	seedActive(sh, "S1", nil, 1000)
	// state/stateColor 都是画布写入的独立字段：fixture 显式写入画布元组，
	// 验证日志投影原样带出。
	stampCanvasState(sh, "S1", "working", sheet.StateClassActive, "#4cc157")
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/session/test/log?sessionID=S1", nil)

	// When
	sessionTestLogHandler(dl, sh, 5).ServeHTTP(recorder, request)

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
	// detail 现在是公开投影的一部分（subFunction 面板按它区分 boss/其他命令
	// 与 unsupported），不再属于禁传字段；该 fixture 的 detail 为空 → omitempty
	// 下不出现。stateColor 也进投影，供前端色块按字段值取色。
	if len(entry) != 7 || entry["id"] == nil || entry["origin"] != "Session" || entry["action"] != "用户输入文字" || entry["result"] != "--" || entry["state"] != "working" || entry["stateColor"] != "#4cc157" {
		t.Fatalf("entry = %#v; want public projection", entry)
	}
	if _, ok := entry["ts"].(float64); !ok {
		t.Fatalf("entry ts = %#v; want JSON number", entry["ts"])
	}
	for _, forbidden := range []string{"sessionID", "agent", "eyeID", "hostID", "kind", "type", "event", "class", "direction"} {
		if _, ok := entry[forbidden]; ok {
			t.Fatalf("entry contains forbidden key %q: %#v", forbidden, entry)
		}
	}
}

func TestSessionTestLogHandler_get_formats_reminding_state(t *testing.T) {
	// Given
	dl := newTestDebugLog()
	dl.AppendDecision("opencode", "S1", "remind_sent", "ok")
	dl.AppendDecision("opencode", "S1", "remind_sent", "ok")
	sh := sheet.New(1, nil)
	seedActive(sh, "S1", nil, 1000)
	if n, ok := sh.Find("S1"); ok {
		n.StateClass = sheet.StateClassActive // 画布写入的类别（提醒态投影读它）
	}
	sh.IncReminderedCount("S1")
	sh.IncReminderedCount("S1")
	recorder := httptest.NewRecorder()

	// When
	sessionTestLogHandler(dl, sh, 5).ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/session/test/log?sessionID=S1", nil))

	// Then
	var response struct {
		Entries []map[string]any `json:"entries"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(response.Entries) != 2 {
		t.Fatalf("entries = %d; want 2", len(response.Entries))
	}
	for _, e := range response.Entries {
		if e["state"] != "reminding 2/5" {
			t.Fatalf("entry = %#v; want live reminding state 2/5", e)
		}
		if e["origin"] != "Center" || e["action"] != "Center 向 Session 发送提醒请求" {
			t.Fatalf("entry = %#v; want translated remind row", e)
		}
	}
}

// TestSessionLogMissingNodeHasNoInventedState pins the missing-node contract:
// a session no longer on the sheet reports an empty state column (the view
// renders its neutral placeholder) instead of a fabricated state name such as
// "deleted" — a name the canvas may have renamed away.
func TestSessionLogMissingNodeHasNoInventedState(t *testing.T) {
	dl := newTestDebugLog()
	dl.Append(debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeUserTextInput, Event: "user_text_input", SessionID: "S1"})
	sh := sheet.New(1, nil) // S1 never lands on the sheet.

	entries := sessionLogEntries(dl, sh, "S1", 5)
	if len(entries) != 1 {
		t.Fatalf("entries = %#v; want one S1 row", entries)
	}
	if entries[0].State != "" {
		t.Fatalf("state = %q; want empty (no invented state name)", entries[0].State)
	}
}

// TestSessionLogUnmappedWatchdogKindSurfacesRaw pins the rename-resilience of
// the action column: a decision kind the translate table does not know shows
// its raw kind instead of being mislabelled as a generic "错误".
func TestSessionLogUnmappedWatchdogKindSurfacesRaw(t *testing.T) {
	origin, action, ok := sessionLogAction(debuglog.DebugEvent{
		Kind: debuglog.KindWatchdog, Type: debuglog.TypeWatchdogError, Event: "node_sheet_create",
	})
	if !ok || origin != "Center" || action != "node_sheet_create" {
		t.Fatalf("got (%q, %q, %v); want (Center, node_sheet_create, true)", origin, action, ok)
	}
}

func TestSessionTestLogHandler_delete_reports_no_per_session_clear(t *testing.T) {
	// Given — the unified log is a filtered view of the shared debug log;
	// DELETE stays for API compatibility but cannot clear a per-session slice.
	dl := newTestDebugLog()
	dl.Append(debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeUserTextInput, Event: "user_text_input", SessionID: "S1"})
	sh := sheet.New(1, nil)
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/session/test/log?sessionID=S1", nil)

	// When
	sessionTestLogHandler(dl, sh, 5).ServeHTTP(recorder, request)

	// Then
	var response struct {
		OK      bool   `json:"ok"`
		Message string `json:"message"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !response.OK || response.Message == "" {
		t.Fatalf("response = %#v; want ok with informational message", response)
	}
	if entries := sessionLogEntries(dl, sh, "S1", 5); len(entries) != 1 {
		t.Fatalf("entries = %#v; want the shared log untouched", entries)
	}
}

func TestSessionTestLogHandler_delete_rejects_missing_session_id(t *testing.T) {
	recorder := httptest.NewRecorder()
	sessionTestLogHandler(newTestDebugLog(), sheet.New(1, nil), 5).ServeHTTP(recorder, httptest.NewRequest(http.MethodDelete, "/api/session/test/log", nil))
	assertJSONError(t, recorder, http.StatusBadRequest, "sessionID required")
}

func TestSessionTestLogHandler_rejects_unsupported_method(t *testing.T) {
	recorder := httptest.NewRecorder()
	sessionTestLogHandler(newTestDebugLog(), sheet.New(1, nil), 5).ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, "/api/session/test/log?sessionID=S1", nil))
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

// TestSessionLogStateReflectsEventSnapshot asserts each row's state column
// comes from the state captured with the event (via SetStateResolver), not the
// live sheet state at read time. The bug being pinned: the session log used to
// stamp every row with the live state (usually "deleted" once the session had
// left the sheet), so historical rows showed the wrong state.
func TestSessionLogStateReflectsEventSnapshot(t *testing.T) {
	dl := newTestDebugLog()
	// Events carry their own state snapshot (as stamped by SetStateResolver
	// at capture time).
	dl.SetStateResolver(func(sessionID string) string { return "frozen" })
	dl.Append(debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeUserTextInput, Event: "user_text_input", SessionID: "S1", State: "working"})
	dl.AppendDecision("opencode", "S1", "poll", "ok")
	dl.Append(debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeSessionAbort, Event: "session_abort", SessionID: "S1", State: "stopped"})

	sh := sheet.New(1, nil)
	// Live sheet: the session is gone (evicted) → live state would be "deleted"
	// for every row under the old behaviour.
	seedActive(sh, "S1", nil, 1000)
	sh.Remove("S1")

	entries := sessionLogEntries(dl, sh, "S1", 5)
	got := []string{}
	for _, e := range entries {
		got = append(got, e.State)
	}
	want := []string{"working", "frozen", "stopped"}
	if len(got) != len(want) {
		t.Fatalf("states = %v; want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("entry %d state = %q; want %q (historical snapshot, not live)", i, got[i], want[i])
		}
	}
}

// TestDebugLogStateResolverStampsAppend asserts SetStateResolver stamps the
// live session state onto both protocol and watchdog events at capture time.
func TestDebugLogStateResolverStampsAppend(t *testing.T) {
	dl := newTestDebugLog()
	call := 0
	dl.SetStateResolver(func(sessionID string) string {
		call++
		if sessionID != "S1" {
			return ""
		}
		return "working"
	})
	dl.Append(debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeUserTextInput, Event: "user_text_input", SessionID: "S1"})
	dl.AppendDecision("opencode", "S1", "poll", "ok")
	// Events without a session are not stamped.
	dl.Append(debuglog.DebugEvent{Kind: debuglog.KindFrame, Type: debuglog.TypeConnOpen, Event: "conn.open"})

	all := dl.List(0)
	var withState int
	for _, e := range all {
		if e.SessionID == "S1" && e.State != "working" {
			t.Fatalf("event %+v: state = %q, want working", e, e.State)
		}
		if e.State != "" {
			withState++
		}
	}
	if withState != 2 {
		t.Fatalf("stamped events = %d; want 2 (S1 protocol + watchdog), all=%v", withState, all)
	}
}
