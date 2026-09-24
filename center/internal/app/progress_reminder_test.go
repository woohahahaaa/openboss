package app

import (
	"context"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

type fakeRemindSender struct {
	sent []string
}

func (f *fakeRemindSender) SendRemind(_ context.Context, sessionID, _ string, _ int64) error {
	f.sent = append(f.sent, sessionID)
	return nil
}

func int64Ptr(v int64) *int64 { return &v }

func findState(t *testing.T, sh *sheet.Sheet, id string) *sheet.Node {
	t.Helper()
	n, ok := sh.Find(id)
	if !ok {
		t.Fatalf("session %s not on sheet", id)
	}
	return n
}

// TestScanProgressRemindersOnceCoversEligibleRoots asserts the eligibility
// matrix of the progress-reminder scan under the anchor design: every root
// session (reported or not) whose reminder-clock anchor is older than the
// interval is reminded; fresh interactions and non-working or child sessions
// are not; a second scan never re-reminds.
func TestScanProgressRemindersOnceCoversEligibleRoots(t *testing.T) {
	sh := sheet.New(5, nil)
	now := time.Now().Unix()
	remindSec := int64(10 * 60)

	// Anchor set at creation (now-3600) → due.
	sh.UpsertActiveFor("opencode", "root-due-working", nil, now-3600)
	sh.UpsertActiveFor("opencode", "root-due-subsession", nil, now-3600)
	findState(t, sh, "root-due-subsession").State = sheet.StateSubsessionWorking
	// Fresh interaction: reporting refreshes the anchor.
	sh.UpsertActiveFor("opencode", "root-fresh", nil, now-3600)
	sh.UpdateProgress("root-fresh", intPtr(10), int64Ptr(7200))
	// Never reported but old anchor (entered the sheet long ago) → due.
	sh.UpsertActiveFor("opencode", "root-never-reported", nil, now-3600)
	// Non-working state → exempt.
	sh.UpsertActiveFor("opencode", "root-stopped", nil, now-3600)
	findState(t, sh, "root-stopped").State = sheet.StateStopped
	// Child session is never scanned.
	sh.UpsertActiveFor("opencode", "child-due", []string{"root-due-working"}, now-3600)

	sender := &fakeRemindSender{}
	sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil)
	if sent != 3 {
		t.Fatalf("sent = %d, want 3 (got %v)", sent, sender.sent)
	}
	for _, want := range []string{"root-due-working", "root-due-subsession", "root-never-reported"} {
		found := false
		for _, id := range sender.sent {
			if id == want {
				found = true
			}
		}
		if !found {
			t.Errorf("expected reminder for %s, sent=%v", want, sender.sent)
		}
	}
	for _, unwanted := range []string{"root-fresh", "root-stopped", "child-due"} {
		for _, id := range sender.sent {
			if id == unwanted {
				t.Errorf("unexpected reminder for %s", unwanted)
			}
		}
	}

	// A second scan must not re-remind: each successful send refreshed the
	// anchor and marked the session paused.
	sender.sent = nil
	if again := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); again != 0 || len(sender.sent) != 0 {
		t.Fatalf("second scan sent=%v (count %d), want none", sender.sent, again)
	}
	if !findState(t, sh, "root-due-working").ProgressPaused {
		t.Error("after a send the session must be marked paused (倒计时查询中)")
	}
}

// TestScanProgressRemindersOnceResetsCadenceOnReport asserts that a fresh
// progress report restarts the reminder clock and clears the paused state.
func TestScanProgressRemindersOnceResetsCadenceOnReport(t *testing.T) {
	sh := sheet.New(5, nil)
	now := time.Now().Unix()
	remindSec := int64(10 * 60)
	sh.UpsertActiveFor("opencode", "root", nil, now-3600)

	sender := &fakeRemindSender{}
	if sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 1 {
		t.Fatalf("first scan sent = %d, want 1", sent)
	}

	// The agent reports now: the clock restarts from the report.
	sh.UpdateProgress("root", intPtr(60), int64Ptr(300))
	if findState(t, sh, "root").ProgressPaused {
		t.Error("a fresh report must clear the paused state")
	}
	if sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 0 {
		t.Fatalf("scan right after a fresh report sent = %d, want 0", sent)
	}
	if sent := scanProgressRemindersOnce(sh, sender, now+11*60, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 1 {
		t.Fatalf("scan after another interval elapsed sent = %d, want 1", sent)
	}
}

// TestScanProgressRemindersOnceSkipRestartsClock asserts that a skip report
// (both fields omitted) restarts the reminder clock exactly like a real
// progress report and clears the paused state.
func TestScanProgressRemindersOnceSkipRestartsClock(t *testing.T) {
	sh := sheet.New(5, nil)
	now := time.Now().Unix()
	remindSec := int64(10 * 60)
	sh.UpsertActiveFor("opencode", "root", nil, now-3600)

	sender := &fakeRemindSender{}
	if sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 1 {
		t.Fatalf("pre-skip scan sent = %d, want 1", sent)
	}

	sh.UpdateProgress("root", nil, nil)
	if findState(t, sh, "root").ProgressPaused {
		t.Error("a skip report must clear the paused state")
	}
	if sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 0 {
		t.Fatalf("scan right after skip sent = %d, want 0", sent)
	}
	if sent := scanProgressRemindersOnce(sh, sender, now+11*60, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 1 {
		t.Fatalf("scan after interval since skip sent = %d, want 1", sent)
	}
}

// TestScanProgressRemindersOnceSkipsCompleted asserts a 100% report marks the
// session stopped via the polling fallback and never gets prompted again.
func TestScanProgressRemindersOnceSkipsCompleted(t *testing.T) {
	sh := sheet.New(5, nil)
	now := time.Now().Unix()
	remindSec := int64(10 * 60)
	sh.UpsertActiveFor("opencode", "root", nil, now-3600)

	sender := &fakeRemindSender{}
	if sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 1 {
		t.Fatalf("first scan sent = %d, want 1", sent)
	}

	sh.UpdateProgress("root", intPtr(100), int64Ptr(0))
	if sent := scanProgressRemindersOnce(sh, sender, now+11*60, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 0 {
		t.Fatalf("completed session still prompted: sent = %d, want 0", sent)
	}
	if state := findState(t, sh, "root").State; state != sheet.StateStopped {
		t.Fatalf("completed session state = %q, want stopped (poll fallback)", state)
	}
}

// TestScanProgressRemindersOnceUsesMinOfIntervalAndEstimate asserts the next
// prompt fires at the earlier of the reminder interval and the agent's own
// remaining-time estimate.
func TestScanProgressRemindersOnceUsesMinOfIntervalAndEstimate(t *testing.T) {
	sh := sheet.New(5, nil)
	now := time.Now().Unix()
	remindSec := int64(10 * 60)
	sh.UpsertActiveFor("opencode", "root", nil, now-3600)
	// Estimate 90s remaining: the prompt waits only 90s, not 10min.
	sh.UpdateProgress("root", intPtr(30), int64Ptr(90))

	sender := &fakeRemindSender{}
	sh.SetProgressAnchorAt("root", now-60)
	if sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 0 {
		t.Fatalf("anchor 60s old (<90s estimate): sent = %d, want 0", sent)
	}
	sh.SetProgressAnchorAt("root", now-100)
	if sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 1 {
		t.Fatalf("anchor 100s old (>90s estimate): sent = %d, want 1", sent)
	}
}

func TestScanProgressRemindersOnceClearsProgressForNonWorkingState(t *testing.T) {
	sh := sheet.New(5, nil)
	now := time.Now().Unix()
	sh.UpsertActiveFor("opencode", "root", nil, now)
	sh.UpdateProgress("root", intPtr(42), int64Ptr(900))
	sh.TouchProgressAnchor("root", now)
	findState(t, sh, "root").State = sheet.StateStopped

	sender := &fakeRemindSender{}
	if sent := scanProgressRemindersOnce(sh, sender, now, 10*60, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 0 {
		t.Fatalf("non-working session sent = %d, want 0", sent)
	}
	node := findState(t, sh, "root")
	if node.ProgressAnchorAt != 0 || node.ProgressReportedAt != 0 || node.ProgressPercent != nil || node.RemainingSeconds != nil || node.ProgressPaused || node.ProgressSkipped {
		t.Fatalf("non-working progress was not cleared: %+v", node)
	}

	node.State = sheet.StateWorking
	if sent := scanProgressRemindersOnce(sh, sender, now, 10*60, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 0 {
		t.Fatalf("freshly restored session sent = %d, want 0", sent)
	}
	if anchor := findState(t, sh, "root").ProgressAnchorAt; anchor != now {
		t.Fatalf("restored session anchor = %d, want %d", anchor, now)
	}
}

// TestRenderProgressTextSubstitutesContext asserts the progress prompt's
// context placeholders: %progressPercent (last reported percent),
// %progressReportedAt (last report HH:MM) and %now (current HH:MM) are
// substituted around the shared %min rendering; the legacy aliases %last_pct /
// %last_at keep working, and a never-reported session gets placeholders
// instead.
func TestRenderProgressTextSubstitutesContext(t *testing.T) {
	base := time.Date(2026, 1, 2, 9, 4, 0, 0, time.Local)
	now := base.Add(37 * time.Minute)
	got := renderProgressText(
		"[openboss] %min min; last %progressPercent at %progressReportedAt; now %now",
		10*60, 42, base.Unix(), now.Unix(),
	)
	want := "[openboss] 10 min; last 42 at " + base.Format("15:04") + "; now " + now.Format("15:04")
	if got != want {
		t.Fatalf("renderProgressText = %q, want %q", got, want)
	}

	legacy := renderProgressText(
		"[openboss] last %last_pct at %last_at",
		10*60, 42, base.Unix(), now.Unix(),
	)
	if legacy != "[openboss] last 42 at "+base.Format("15:04") {
		t.Fatalf("legacy alias render = %q", legacy)
	}

	vocab := renderProgressText(
		"[openboss] every %progressReportRemindMin min; now %currentTime",
		10*60, 0, 0, now.Unix(),
	)
	if vocab != "[openboss] every 10 min; now "+now.Format("15:04") {
		t.Fatalf("activity-vocabulary render = %q", vocab)
	}

	never := renderProgressText(
		"[openboss] last %progressPercent at %progressReportedAt",
		10*60, 0, 0, now.Unix(),
	)
	if never != "[openboss] last -- at not reported yet" {
		t.Fatalf("never-reported render = %q", never)
	}
}
