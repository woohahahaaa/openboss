package topologystore

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// Poll-error debounce, driven through the shipped default canvas: one or two
// consecutive query errors no longer flip a working session (a transient blip
// must not kill a live session), and the third writes the terminal `error`
// state (with both poll-error streak fields reset) and leaves the poll list —
// `error` is not in 查询请求常量, so the session is never polled again. That is
// the canvas-side answer to "fallback answers must not delete a session": the
// terminal state is driven by the session's OWN unanswered polls, never by
// another eye's "not found".
func TestBuiltinFlowPollErrorDebounce(t *testing.T) {
	// Given — one working session whose owner never answers.
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	defer base.SetRuntime(nil)
	sh.EnsureNodeForHost("opencode", "h1", "E", nil)
	base.EditSheet(base.SheetOption{Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "E", WriteField: "State", NewValue: "working", Mode: "writeThenRead"})
	queries := 0
	base.SetRuntime(&base.Runtime{
		Sheet: sh,
		QuerySession: func(_, _, sid string) (string, string, map[string]string) {
			if sid == "E" {
				queries++
			}
			return "error", "owner eye did not answer", nil
		},
	})
	eng, err := base.NewEngine(BuiltinDefaultFlow(), nodelogic.NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine(builtin): %v", err)
	}
	cycle := func(n int) {
		t.Helper()
		for i := 0; i < n; i++ {
			if err := eng.RunPollResult(map[string]any{}); err != nil {
				t.Fatalf("RunPollResult: %v", err)
			}
		}
	}
	state := func() string {
		t.Helper()
		n, ok := sh.Find("E")
		if !ok {
			return ""
		}
		return n.State
	}

	// When — the first two consecutive errors arrive.
	cycle(2)

	// Then — the session is untouched and the streak counts the errors.
	if s := state(); s != "working" {
		t.Fatalf("after 2 error cycles → %q, want working (debounce)", s)
	}
	if n, _ := sh.Find("E"); n.PollErrorStreak != 2 || n.PollErrorStreakAt == 0 {
		t.Fatalf("streak = %d (at %d), want 2 with a start timestamp", n.PollErrorStreak, n.PollErrorStreakAt)
	}

	// When — the third error crosses the threshold.
	cycle(1)

	// Then — the terminal `error` state, with both streak fields reset so a
	// session re-reported by its EYE starts counting from scratch.
	if s := state(); s != "error" {
		t.Fatalf("after 3 error cycles → %q, want error", s)
	}
	if n, _ := sh.Find("E"); n.PollErrorStreak != 0 || n.PollErrorStreakAt != 0 {
		t.Fatalf("streaks after the error write = %d/%d, want 0/0", n.PollErrorStreak, n.PollErrorStreakAt)
	}
	if n, _ := sh.Find("E"); n.StateColor != "#868686" {
		t.Fatalf("StateColor after the error write = %q, want #868686", n.StateColor)
	}
	if got := queries; got != 3 {
		t.Fatalf("queries before the terminal state = %d, want 3", got)
	}

	// When — the next poll sweep runs.
	cycle(1)

	// Then — `error` is terminal and out of 查询请求常量: the session is not
	// polled (and therefore never touched) again.
	if got := queries; got != 3 {
		t.Fatalf("queries after the terminal state = %d, want 3 (error must leave the poll list)", got)
	}
	if s := state(); s != "error" {
		t.Fatalf("after a further sweep → %q, want error (terminal)", s)
	}
}

// TestBuiltinFlowErrorStateNotInPollList pins the canvas-data half of "error is
// terminal": `error` must never join 查询请求常量 — the state filter feeding
// the EYE poll list — so a session parked in error is not queried again. The
// legacy system_error stays in the list (historical rows keep being polled and
// may still revive).
func TestBuiltinFlowErrorStateNotInPollList(t *testing.T) {
	var doc struct {
		Nodes []struct {
			Data struct {
				Nickname string            `json:"nickname"`
				Values   map[string]string `json:"values"`
			} `json:"data"`
		} `json:"nodes"`
	}
	if err := json.Unmarshal(BuiltinDefaultFlow(), &doc); err != nil {
		t.Fatalf("builtin flow does not parse: %v", err)
	}
	filter := ""
	for _, n := range doc.Nodes {
		if n.Data.Nickname == "查询请求常量" {
			filter = n.Data.Values["value"]
		}
	}
	if filter == "" {
		t.Fatal("出厂画布缺少「查询请求常量」")
	}
	for _, state := range strings.Split(filter, ";") {
		if strings.TrimSpace(state) == "error" {
			t.Fatalf("查询请求常量 含 error：%q（error 是终态，不能再进轮询清单）", filter)
		}
	}
	if !strings.Contains(filter, "system_error") {
		t.Fatalf("查询请求常量 = %q，应保留 system_error（历史行仍要轮询）", filter)
	}
}
