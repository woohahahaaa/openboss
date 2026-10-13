package debuglog

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestSanitize_redactsCredentialsAndTokens pins the privacy boundary:
// token/cookie/authorization/secret patterns and bare Bearer/JWT values are
// replaced with REDACTED and can never survive into the log.
func TestSanitize_redactsCredentialsAndTokens(t *testing.T) {
	cases := []struct{ in, secret string }{
		{"Authorization: Bearer sk-abc123def456", "sk-abc123def456"},
		{"authorization=Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig"},
		{"Cookie: session=abc123; other=1", "session=abc123"},
		{"token=secret-token-value", "secret-token-value"},
		{`api_key = "my-api-key-123"`, "my-api-key-123"},
		{"client_secret: shh-dont-tell", "shh-dont-tell"},
		{"password= hunter2", "hunter2"},
		{"Bearer sk-abcdef", "sk-abcdef"},
		{"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature"},
	}
	for _, c := range cases {
		out := Sanitize(c.in)
		if strings.Contains(out, c.secret) {
			t.Errorf("Sanitize(%q) = %q, secret %q leaked", c.in, out, c.secret)
		}
		if !strings.Contains(out, "REDACTED") {
			t.Errorf("Sanitize(%q) = %q, want REDACTED", c.in, out)
		}
	}
}

func TestSanitize_redactsBeforeTruncation(t *testing.T) {
	secret := "token=THE-SECRET-VALUE"
	in := secret + strings.Repeat("x", MaxDetailLen*2)
	out := Sanitize(in)
	if strings.Contains(out, "THE-SECRET-VALUE") {
		t.Fatalf("secret leaked across truncation boundary: %q", out)
	}
	if !strings.Contains(out, "REDACTED") {
		t.Fatalf("expected REDACTED in %q", out)
	}
}

func TestSanitize_capsOversizedInputBeforeRedaction(t *testing.T) {
	secret := "Authorization: Bearer tail-secret-xyz"
	in := strings.Repeat("a", redactInputCap) + secret
	out := Sanitize(in)
	if strings.Contains(out, "tail-secret-xyz") {
		t.Fatalf("secret beyond input cap leaked: %q", out)
	}
	if !strings.HasSuffix(out, "…") {
		t.Fatalf("expected truncation ellipsis in %q", out)
	}
}

func TestSanitize_truncatesDetailToMaxDetailLen(t *testing.T) {
	out := Sanitize(strings.Repeat("a", MaxDetailLen+100))
	if runes := len([]rune(out)); runes > MaxDetailLen+1 {
		t.Fatalf("detail length %d exceeds bound", runes)
	}
	if !strings.HasSuffix(out, "…") {
		t.Fatalf("truncation ellipsis missing: %q", out)
	}
}

// TestAppend_isAlwaysOn pins that a fresh log has no Enable/Disable switch:
// Append on a brand-new store retains the event immediately.
func TestAppend_isAlwaysOn(t *testing.T) {
	l := New("")
	l.Append(DebugEvent{Event: "kept"})
	if got := len(l.List(0)); got != 1 {
		t.Fatalf("new log dropped event: %d events, want 1", got)
	}
}

func TestAppend_ringBufferBounded(t *testing.T) {
	l := New("")
	n := MaxEvents + 250
	for i := 0; i < n; i++ {
		l.Append(DebugEvent{Event: fmt.Sprintf("e%d", i)})
	}
	events := l.List(0)
	if len(events) != MaxEvents {
		t.Fatalf("List(0) len = %d, want %d", len(events), MaxEvents)
	}
	if events[0].ID != int64(n) {
		t.Fatalf("newest ID = %d, want %d", events[0].ID, n)
	}
	if events[len(events)-1].ID != int64(n-MaxEvents+1) {
		t.Fatalf("oldest retained ID = %d, want %d", events[len(events)-1].ID, n-MaxEvents+1)
	}
}

func TestList_limitAndOrder(t *testing.T) {
	l := New("")
	for i := 1; i <= 5; i++ {
		l.Append(DebugEvent{Event: fmt.Sprintf("e%d", i)})
	}
	all := l.List(0)
	if len(all) != 5 || all[0].Event != "e5" || all[4].Event != "e1" {
		t.Fatalf("List(0) = %+v, want e5..e1", all)
	}
	limited := l.List(2)
	if len(limited) != 2 || limited[0].Event != "e5" || limited[1].Event != "e4" {
		t.Fatalf("List(2) = %+v, want e5,e4", limited)
	}
}

// TestAppend_protocolClass_sanitizesAtBoundary pins that payload-derived
// fields are truncated and detail redacted for protocol class, even when
// the caller passes a raw secret.
func TestAppend_protocolClass_sanitizesAtBoundary(t *testing.T) {
	l := New("")
	l.Append(DebugEvent{
		SessionID: strings.Repeat("s", 500),
		Type:      strings.Repeat("t", 100),
		Detail:    "token=super-secret-raw",
	})
	events := l.List(0)
	if len(events) != 1 {
		t.Fatalf("events = %+v", events)
	}
	e := events[0]
	if e.Class != ClassProtocol {
		t.Fatalf("class = %q, want %q", e.Class, ClassProtocol)
	}
	if strings.Contains(e.Detail, "super-secret-raw") {
		t.Fatalf("raw secret retained: %q", e.Detail)
	}
	if runes := len([]rune(e.SessionID)); runes > 201 {
		t.Fatalf("sessionID not truncated: %d runes", runes)
	}
	if runes := len([]rune(e.Type)); runes > 65 {
		t.Fatalf("type not truncated: %d runes", runes)
	}
}

// TestAppendDecision_watchdogClass_skipsSanitization pins the asymmetric
// contract: watchdog-class events keep their raw detail (because user
// message previews and tool output may legitimately appear) and are tagged
// with the watchdog class and kind.
func TestAppendDecision_watchdogClass_skipsSanitization(t *testing.T) {
	l := New("")
	l.AppendDecision("opencode", "S1", "remind_sent", "count=3 limit=10, user said: token=should-NOT-be-redacted")
	events := l.List(0)
	if len(events) != 1 {
		t.Fatalf("events = %+v", events)
	}
	e := events[0]
	if e.Class != ClassWatchdog {
		t.Fatalf("class = %q, want %q", e.Class, ClassWatchdog)
	}
	if e.Kind != KindWatchdog {
		t.Fatalf("kind = %q, want %q", e.Kind, KindWatchdog)
	}
	if e.Type != TypeWatchdogRemind || e.Result != ResultSuccess {
		t.Fatalf("type/result = %q/%q, want %q/%q", e.Type, e.Result, TypeWatchdogRemind, ResultSuccess)
	}
	if !strings.Contains(e.Detail, "token=should-NOT-be-redacted") {
		t.Fatalf("watchdog detail was sanitized: %q", e.Detail)
	}
}

// TestAppendDecision_kindMapping pins the closed (kind -> type, result) map
// for every legacy runtime decision kind.
func TestAppendDecision_kindMapping(t *testing.T) {
	cases := []struct {
		kind   string
		wantTp string
		wantRe string
	}{
		{"poll", TypeWatchdogPoll, ResultSuccess},
		{"poll_error", TypeWatchdogPoll, ResultFailure},
		{"enqueue", TypeWatchdogEnqueue, ""},
		{"evict", TypeWatchdogEvict, ""},
		{"remind_sent", TypeWatchdogRemind, ResultSuccess},
		{"remind_maxed", TypeWatchdogRemind, ResultNone},
		{"remind_aborted", TypeWatchdogRemind, ResultFailure},
		{"remind_send_failed", TypeWatchdogRemind, ResultFailure},
		{"remind_skip", TypeWatchdogRemind, ResultSkipped},
		{"remind_failed", TypeWatchdogRemind, ResultSkipped},
		{"progress_remind_sent", TypeWatchdogProgress, ResultSuccess},
		{"error", TypeWatchdogError, ResultFailure},
		// Node canvas actions (base.ReportToDebugConsole kinds).
		{"expose_dangling", TypeNodeExposeDangling, ResultFailure},
	}
	for _, c := range cases {
		gotTp, gotRe := watchdogTypeAndResult(c.kind)
		if gotTp != c.wantTp || gotRe != c.wantRe {
			t.Errorf("kind %q -> (%q, %q), want (%q, %q)", c.kind, gotTp, gotRe, c.wantTp, c.wantRe)
		}
	}
	// Unknown kinds collapse to watchdog.error so they remain visible.
	if tp, re := watchdogTypeAndResult("never-seen-kind"); tp != TypeWatchdogError || re != "" {
		t.Errorf("unknown kind -> (%q, %q), want (%q, \"\")", tp, re, TypeWatchdogError)
	}
}

// TestListFiltered_byClassAgentSession pins the filter contract: each
// non-empty filter is an exact match; empty disables that filter.
func TestListFiltered_byClassAgentSession(t *testing.T) {
	l := New("")
	l.Append(DebugEvent{Class: ClassProtocol, Agent: "opencode", SessionID: "S1", Event: "frame1"})
	l.Append(DebugEvent{Class: ClassProtocol, Agent: "workbuddy", SessionID: "S2", Event: "frame2"})
	l.AppendDecision("opencode", "S1", "remind_sent", "ok")

	all := l.ListFiltered(Filter{}, 0)
	if len(all) != 3 {
		t.Fatalf("no-filter list = %d, want 3", len(all))
	}

	onlyProtocol := l.ListFiltered(Filter{Class: ClassProtocol}, 0)
	if len(onlyProtocol) != 2 {
		t.Fatalf("class=protocol list = %d, want 2", len(onlyProtocol))
	}

	onlyWatchdog := l.ListFiltered(Filter{Class: ClassWatchdog}, 0)
	if len(onlyWatchdog) != 1 {
		t.Fatalf("class=watchdog list = %d, want 1", len(onlyWatchdog))
	}

	byAgent := l.ListFiltered(Filter{Agent: "opencode"}, 0)
	if len(byAgent) != 2 {
		t.Fatalf("agent=opencode list = %d, want 2", len(byAgent))
	}

	bySession := l.ListFiltered(Filter{SessionID: "S1"}, 0)
	if len(bySession) != 2 {
		t.Fatalf("sessionID=S1 list = %d, want 2", len(bySession))
	}

	combined := l.ListFiltered(Filter{Class: ClassProtocol, Agent: "workbuddy"}, 0)
	if len(combined) != 1 || combined[0].Event != "frame2" {
		t.Fatalf("class+agent filter list = %+v, want [frame2]", combined)
	}

	limited := l.ListFiltered(Filter{}, 1)
	if len(limited) != 1 {
		t.Fatalf("limit=1 list = %d, want 1", len(limited))
	}
}

// TestDiskPersistence_survivesRestart pins the always-on durable contract:
// events written before close must be readable after a fresh New() against
// the same path. Backing file is JSONL, one DebugEvent per line.
func TestDiskPersistence_survivesRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "debug.log.jsonl")
	l := New(path)
	l.Append(DebugEvent{Type: TypeUserTextInput, Event: "frame", Detail: "alpha"})
	l.AppendDecision("opencode", "S1", "remind_sent", "beta")
	if err := l.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	reloaded := New(path)
	events := reloaded.List(0)
	if len(events) != 2 {
		t.Fatalf("reloaded events = %d, want 2", len(events))
	}
	// Newest first: watchdog decision then protocol frame.
	if events[0].Class != ClassWatchdog || events[0].Detail != "beta" {
		t.Fatalf("newest reloaded = %+v, want watchdog/beta", events[0])
	}
	if events[1].Class != ClassProtocol || events[1].Event != "frame" {
		t.Fatalf("oldest reloaded = %+v, want protocol/frame", events[1])
	}
	// nextID continues across restart so subsequent events get fresh ids.
	more := reloaded.List(0)
	lastID := more[0].ID
	reloaded.Append(DebugEvent{Event: "next"})
	if id := reloaded.List(0)[0].ID; id != lastID+1 {
		t.Fatalf("next id = %d, want %d (continuation)", id, lastID+1)
	}
	if err := reloaded.Close(); err != nil {
		t.Fatalf("close reload: %v", err)
	}
}

// TestDiskPersistence_compactsWhenOverCap pins the bounded-disk contract:
// when the file grows past MaxDiskBytes the oldest compactionFraction of
// lines is dropped on the next append.
func TestDiskPersistence_compactsWhenOverCap(t *testing.T) {
	path := filepath.Join(t.TempDir(), "debug.log.jsonl")
	l := New(path)
	// Each line is roughly 200 bytes (an Event with a moderately long
	// Detail); MaxDiskBytes/200 * 2 lines guarantees we cross the cap.
	target := (MaxDiskBytes / 200) * 2
	for i := 0; i < target; i++ {
		l.Append(DebugEvent{
			Type:   TypeAck,
			Event:  fmt.Sprintf("e%05d", i),
			Detail: strings.Repeat("x", 100),
		})
	}
	if err := l.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if info.Size() > MaxDiskBytes {
		t.Fatalf("file size %d exceeds MaxDiskBytes %d (compaction did not run)", info.Size(), MaxDiskBytes)
	}
	// Reload and confirm the newest line survived.
	reloaded := New(path)
	events := reloaded.List(0)
	if len(events) == 0 {
		t.Fatal("reloaded events empty after compaction")
	}
	if events[0].Event != fmt.Sprintf("e%05d", target-1) {
		t.Fatalf("newest event after compaction = %q, want e%05d", events[0].Event, target-1)
	}
	if err := reloaded.Close(); err != nil {
		t.Fatalf("close reload: %v", err)
	}
}

// TestDiskPersistence_reloadsAreTolerantToBadLines pins the replay recovery:
// a single malformed line in the file must not poison the whole replay.
func TestDiskPersistence_reloadsAreTolerantToBadLines(t *testing.T) {
	path := filepath.Join(t.TempDir(), "debug.log.jsonl")
	if err := os.WriteFile(path, []byte(`{ "id":1,"class":"protocol","type":"user_text_input","event":"ok" }`+"\n"+`this is not json`+"\n"+`{ "id":2,"class":"watchdog","type":"watchdog.poll","event":"ok2" }`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	l := New(path)
	events := l.List(0)
	if len(events) != 2 {
		t.Fatalf("events = %d, want 2 (malformed line skipped)", len(events))
	}
	if events[0].ID != 2 || events[1].ID != 1 {
		t.Fatalf("ids = [%d %d], want [2 1]", events[0].ID, events[1].ID)
	}
	if err := l.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
}

// TestPageFromDisk_pagesFileBackwards pins the lazy-load contract the debug
// console UI depends on: pages are read straight from the backing JSONL file
// (newest first, id < before, exclusive), hasMore reports whether older
// events remain, and the final page reaches the first line of the file.
func TestPageFromDisk_pagesFileBackwards(t *testing.T) {
	path := filepath.Join(t.TempDir(), "debug.log.jsonl")
	l := New(path)
	const n = 25
	for i := 1; i <= n; i++ {
		l.Append(DebugEvent{Event: fmt.Sprintf("e%02d", i)})
	}
	if err := l.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	page1, hasMore := l.PageFromDisk(0, 10)
	if !hasMore || len(page1) != 10 {
		t.Fatalf("page1 = %d events hasMore=%v, want 10/true", len(page1), hasMore)
	}
	if page1[0].ID != n || page1[9].ID != n-9 {
		t.Fatalf("page1 ids = %d..%d, want %d..%d", page1[0].ID, page1[9].ID, n, n-9)
	}

	page2, hasMore2 := l.PageFromDisk(page1[9].ID, 10)
	if !hasMore2 || len(page2) != 10 {
		t.Fatalf("page2 = %d events hasMore=%v, want 10/true", len(page2), hasMore2)
	}
	if page2[0].ID != n-10 || page2[9].ID != n-19 {
		t.Fatalf("page2 ids = %d..%d, want %d..%d", page2[0].ID, page2[9].ID, n-10, n-19)
	}

	page3, hasMore3 := l.PageFromDisk(page2[9].ID, 10)
	if hasMore3 || len(page3) != 5 {
		t.Fatalf("page3 = %d events hasMore=%v, want 5/false", len(page3), hasMore3)
	}
	if page3[0].ID != 5 || page3[4].ID != 1 {
		t.Fatalf("page3 ids = %d..%d, want 5..1", page3[0].ID, page3[4].ID)
	}
}

// TestPageFromDisk_inMemoryFallbackAndBadLines pins that an in-memory-only
// log (no backing file) pages from the ring, and malformed lines in the file
// are skipped instead of breaking the page.
func TestPageFromDisk_inMemoryFallbackAndBadLines(t *testing.T) {
	mem := New("")
	mem.Append(DebugEvent{Event: "a"})
	mem.Append(DebugEvent{Event: "b"})
	mem.Append(DebugEvent{Event: "c"})
	page, hasMore := mem.PageFromDisk(0, 2)
	if !hasMore || len(page) != 2 || page[0].Event != "c" || page[1].Event != "b" {
		t.Fatalf("in-memory page = %+v hasMore=%v, want [c b]/true", page, hasMore)
	}
	page2, hasMore2 := mem.PageFromDisk(page[1].ID, 2)
	if hasMore2 || len(page2) != 1 || page2[0].Event != "a" {
		t.Fatalf("in-memory page2 = %+v hasMore=%v, want [a]/false", page2, hasMore2)
	}

	path := filepath.Join(t.TempDir(), "debug.log.jsonl")
	body := `{"id":1,"class":"protocol","event":"a"}` + "\n" +
		"this is not json" + "\n" +
		`{"id":2,"class":"protocol","event":"b"}` + "\n"
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	l := New(path)
	defer l.Close()
	filePage, fileHasMore := l.PageFromDisk(0, 10)
	if fileHasMore || len(filePage) != 2 || filePage[0].ID != 2 || filePage[1].ID != 1 {
		t.Fatalf("file page = %+v hasMore=%v, want ids [2 1]/false", filePage, fileHasMore)
	}
}

// TestClear_truncatesFileAndMemory pins that Clear wipes both the in-memory
// ring and the on-disk file so a later List returns empty even across
// restarts, and that persistence stays active afterwards.
func TestClear_truncatesFileAndMemory(t *testing.T) {
	path := filepath.Join(t.TempDir(), "debug.log.jsonl")
	l := New(path)
	l.Append(DebugEvent{Event: "frame"})
	l.AppendDecision("opencode", "S1", "remind_sent", "ok")
	l.Clear()
	if events := l.List(0); len(events) != 0 {
		t.Fatalf("events after Clear = %d, want 0", len(events))
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("file missing after Clear: %v", err)
	}
	if info.Size() != 0 {
		t.Fatalf("file size after Clear = %d, want 0", info.Size())
	}
	// Persistence stays active: a fresh write lands on disk and survives reload.
	l.Append(DebugEvent{Type: TypeUserTextInput, Event: "after-clear"})
	if err := l.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	reloaded := New(path)
	events := reloaded.List(0)
	if len(events) != 1 || events[0].Event != "after-clear" {
		t.Fatalf("reloaded events = %+v, want [after-clear]", events)
	}
	if err := reloaded.Close(); err != nil {
		t.Fatalf("close reloaded: %v", err)
	}
}

// TestSubscribe_streamsLiveEvents pins that the subscriber channel receives
// every committed event regardless of class.
func TestSubscribe_streamsLiveEvents(t *testing.T) {
	l := New("")
	ch, unsub := l.Subscribe()
	defer unsub()
	l.Append(DebugEvent{Event: "frame", Detail: "one"})
	l.AppendDecision("opencode", "S1", "remind_sent", "two")
	deadline := time.After(2 * time.Second)
	got := 0
	for got < 2 {
		select {
		case e := <-ch:
			if e.Event == "" {
				t.Fatalf("got empty event: %+v", e)
			}
			got++
		case <-deadline:
			t.Fatalf("timeout: got %d/2 events", got)
		}
	}
}

func TestTypeEnumeration_isClosedAndUnique(t *testing.T) {
	types := []string{
		TypeFrameRegister, TypeFrameHeartbeat, TypeFrameUnregister,
		TypeUserTextInput, TypeUserCommand, TypeAgentTextOutput, TypeAgentToolCall,
		TypeSessionAbort, TypeSessionIdle, TypeSessionDeleted,
		TypeToolBoss, TypeToolBossStop,
		TypeToolBossProgress, TypeAck, TypeError, TypeDebugInfo, TypeSessionInfo,
		TypeCmdSendMessage, TypeCmdAbort, TypeCmdOCSessionGet,
		TypeResultOk, TypeResultError, TypeResultTimeout, TypeResultNotFound, TypeResultSkipped,
		TypeVersionGate, TypeConnOpen, TypeConnClosed,
		TypeGateDenial, TypeWatchdogPoll, TypeWatchdogEnqueue, TypeWatchdogEvict,
		TypeWatchdogRemind, TypeWatchdogProgress, TypeWatchdogError,
		TypeSubsessionWorking, TypeSubsessionFinished, TypeAutoStopped,
		TypeTimeoutNoActivity, TypePairedEye, TypeActivityReset,
	}
	seen := make(map[string]bool, len(types))
	for _, tt := range types {
		if tt == "" {
			t.Fatal("empty type constant in the closed set")
		}
		if seen[tt] {
			t.Fatalf("duplicate type constant %q", tt)
		}
		seen[tt] = true
	}
}

// TestAppend_retainsType pins that the semantic event type survives the
// capture boundary and round-trips through List.
func TestAppend_retainsType(t *testing.T) {
	l := New("")
	l.Append(DebugEvent{Type: TypeUserTextInput, Event: "user_text_input"})
	l.Append(DebugEvent{Type: TypeCmdSendMessage, Event: "send.message"})
	l.Append(DebugEvent{})
	events := l.List(0)
	if len(events) != 3 {
		t.Fatalf("events = %+v", events)
	}
	if events[2].Type != TypeUserTextInput || events[1].Type != TypeCmdSendMessage || events[0].Type != "" {
		t.Fatalf("types = [%q %q %q], want [session.active.user cmd.send_message \"\"]",
			events[2].Type, events[1].Type, events[0].Type)
	}
	for _, e := range events {
		if e.Class != ClassProtocol {
			t.Fatalf("protocol Append produced non-protocol class: %+v", e)
		}
	}
}

// TestAppendDecision_wireShape pins the on-disk JSON shape for a watchdog
// event so the web UI's TypeScript interface stays in lock-step.
func TestAppendDecision_wireShape(t *testing.T) {
	path := filepath.Join(t.TempDir(), "debug.log.jsonl")
	l := New(path)
	l.AppendDecision("opencode", "S1", "remind_sent", "ok")
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(string(raw))), &got); err != nil {
		t.Fatalf("line is not valid JSON: %v", err)
	}
	for _, key := range []string{"id", "ts", "class", "kind", "sessionID", "agent", "event", "type", "result", "detail"} {
		if _, ok := got[key]; !ok {
			t.Errorf("missing key %q in on-disk event: %v", key, got)
		}
	}
	if got["class"] != ClassWatchdog || got["kind"] != KindWatchdog || got["type"] != TypeWatchdogRemind {
		t.Errorf("unexpected class/kind/type: %v", got)
	}
	ts, ok := got["ts"].(float64)
	if !ok || ts <= 0 {
		t.Errorf("watchdog ts = %v, want a real Unix-millisecond timestamp (regression: AppendDecision used to omit TS)", got["ts"])
	}
}

// TestCommitFillsMissingTimestamp pins the zero-timestamp guard: an event
// appended without a TS must be stamped with the current time so the UI never
// renders a bogus 1970 epoch time (08:00 in UTC+8) for it.
func TestCommitFillsMissingTimestamp(t *testing.T) {
	l := New("")
	l.AppendDecision("opencode", "S1", "poll", "ok")
	l.Append(DebugEvent{Type: TypeUserTextInput, Event: "user_text_input"})
	events := l.List(0)
	if len(events) != 2 {
		t.Fatalf("events = %+v, want 2", events)
	}
	for _, e := range events {
		if e.TS <= 0 {
			t.Errorf("event ts = %d, want filled by commit", e.TS)
		}
	}
}

// TestConcurrentCommitsKeepStrictIDOrder pins the commit ordering guarantee:
// ID assignment, disk persistence, and the live broadcast all happen under
// one lock, so concurrent commits can never surface out of order. A swapped
// pair previously reached the UI stream and its "ids reset" guard wiped the
// whole console buffer.
func TestConcurrentCommitsKeepStrictIDOrder(t *testing.T) {
	path := filepath.Join(t.TempDir(), "debug.log.jsonl")
	l := New(path)
	var wg sync.WaitGroup
	for i := 0; i < 40; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			l.Append(DebugEvent{Type: TypeUserTextInput, Event: "user_text_input"})
			l.AppendDecision("agent", "S1", "poll", fmt.Sprintf("t%d", i))
		}(i)
	}
	wg.Wait()

	events := l.List(0)
	if len(events) != 80 {
		t.Fatalf("events = %d, want 80", len(events))
	}
	// List is newest-first: ids must be strictly descending.
	for i := 1; i < len(events); i++ {
		if events[i-1].ID <= events[i].ID {
			t.Fatalf("ring ids not strictly ordered at %d: %d then %d", i, events[i-1].ID, events[i].ID)
		}
	}

	// The on-disk order must match the ID order too (strictly ascending).
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	prev := int64(0)
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		var e DebugEvent
		if err := json.Unmarshal([]byte(line), &e); err != nil {
			t.Fatalf("bad line: %v", err)
		}
		if e.ID <= prev {
			t.Fatalf("disk ids not strictly ascending: %d then %d", prev, e.ID)
		}
		prev = e.ID
	}
}
