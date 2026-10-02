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
// matrix of the new progress-reminder scan: a live root whose reminder clock
// (C+D) has elapsed is reminded; a session with a fresh reminder clock and a
// live estimate is not; non-working and child sessions are exempt; a session
// with C empty gets it initialized to now and is not prompted yet.
func TestScanProgressRemindersOnceCoversEligibleRoots(t *testing.T) {
	sh := sheet.New(5, nil)
	now := time.Now().Unix()
	remindSec := int64(10 * 60)

	// C older than the interval → due.
	sh.UpsertActiveFor("opencode", "root-due-working", nil, now-3600)
	sh.SetProgressRemindedAt("root-due-working", now-3600)
	sh.UpsertActiveFor("opencode", "root-due-subsession", nil, now-3600)
	sh.SetProgressRemindedAt("root-due-subsession", now-3600)
	findState(t, sh, "root-due-subsession").State = sheet.StateSubsessionWorking
	// Fresh reminder clock + far-future estimate → not due.
	sh.UpsertActiveFor("opencode", "root-fresh", nil, now-3600)
	sh.SetProgressRemindedAt("root-fresh", now)
	sh.UpdateProgress("root-fresh", intPtr(10), int64Ptr(7200))
	// C empty → the scan initializes it to now; no prompt on first sight.
	sh.UpsertActiveFor("opencode", "root-never-reported", nil, now-3600)
	// Non-working state → exempt.
	sh.UpsertActiveFor("opencode", "root-stopped", nil, now-3600)
	sh.SetProgressRemindedAt("root-stopped", now-3600)
	findState(t, sh, "root-stopped").State = sheet.StateStopped
	// Child session is never scanned.
	sh.UpsertActiveFor("opencode", "child-due", []string{"root-due-working"}, now-3600)
	sh.SetProgressRemindedAt("child-due", now-3600)

	sender := &fakeRemindSender{}
	sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil)
	if sent != 2 {
		t.Fatalf("sent = %d, want 2 (got %v)", sent, sender.sent)
	}
	for _, want := range []string{"root-due-working", "root-due-subsession"} {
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
	for _, unwanted := range []string{"root-fresh", "root-never-reported", "root-stopped", "child-due"} {
		for _, id := range sender.sent {
			if id == unwanted {
				t.Errorf("unexpected reminder for %s", unwanted)
			}
		}
	}

	// A second scan must not re-remind: each successful send moved C to now.
	sender.sent = nil
	if again := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); again != 0 || len(sender.sent) != 0 {
		t.Fatalf("second scan sent=%v (count %d), want none", sender.sent, again)
	}
	if c := findState(t, sh, "root-due-working").ProgressRemindedAt; c != now {
		t.Fatalf("after a send C = %d, want %d", c, now)
	}
	if c := findState(t, sh, "root-never-reported").ProgressRemindedAt; c != now {
		t.Fatalf("C-empty session C = %d, want %d (initialized on first sight)", c, now)
	}
}

// TestScanProgressRemindersOnceResetsCadenceOnReport asserts that a fresh
// report with a live estimate does not prompt while the interval clock is
// still running, and the interval still fires once C+D elapses.
func TestScanProgressRemindersOnceResetsCadenceOnReport(t *testing.T) {
	sh := sheet.New(5, nil)
	now := time.Now().Unix()
	remindSec := int64(10 * 60)
	sh.UpsertActiveFor("opencode", "root", nil, now-3600)
	sh.SetProgressRemindedAt("root", now-3600)

	sender := &fakeRemindSender{}
	if sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 1 {
		t.Fatalf("first scan sent = %d, want 1", sent)
	}

	// The agent reports now with 300s remaining: not due on the next scan.
	sh.UpdateProgress("root", intPtr(60), int64Ptr(300))
	if sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 0 {
		t.Fatalf("scan right after a fresh report sent = %d, want 0", sent)
	}
	if sent := scanProgressRemindersOnce(sh, sender, now+11*60, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 1 {
		t.Fatalf("scan after another interval elapsed sent = %d, want 1", sent)
	}
}

// TestScanProgressRemindersOnceSkipDoesNotPrompt asserts that a skip report
// (both fields omitted) clears the values and does not prompt before the
// interval elapses.
func TestScanProgressRemindersOnceSkipDoesNotPrompt(t *testing.T) {
	sh := sheet.New(5, nil)
	now := time.Now().Unix()
	remindSec := int64(10 * 60)
	sh.UpsertActiveFor("opencode", "root", nil, now-3600)
	sh.SetProgressRemindedAt("root", now-3600)

	sender := &fakeRemindSender{}
	if sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 1 {
		t.Fatalf("pre-skip scan sent = %d, want 1", sent)
	}

	sh.UpdateProgress("root", nil, nil)
	if n := findState(t, sh, "root"); n.ProgressPercent != nil || n.RemainingSeconds != nil {
		t.Fatalf("skip must clear values: %+v", n)
	}
	if sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 0 {
		t.Fatalf("scan right after skip sent = %d, want 0", sent)
	}
	if sent := scanProgressRemindersOnce(sh, sender, now+11*60, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 1 {
		t.Fatalf("scan after interval since skip sent = %d, want 1", sent)
	}
}

// TestScanProgressRemindersOnceSkipsCompleted asserts a 100% report applies
// the stop rule via the polling fallback (no live child → stopped), clears
// the progress fields and never gets prompted again.
func TestScanProgressRemindersOnceSkipsCompleted(t *testing.T) {
	sh := sheet.New(5, nil)
	now := time.Now().Unix()
	remindSec := int64(10 * 60)
	sh.UpsertActiveFor("opencode", "root", nil, now-3600)
	sh.SetProgressRemindedAt("root", now-3600)

	sender := &fakeRemindSender{}
	if sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 1 {
		t.Fatalf("first scan sent = %d, want 1", sent)
	}

	sh.UpdateProgress("root", intPtr(100), int64Ptr(0))
	if sent := scanProgressRemindersOnce(sh, sender, now+11*60, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 0 {
		t.Fatalf("completed session still prompted: sent = %d, want 0", sent)
	}
	node := findState(t, sh, "root")
	if node.State != sheet.StateStopped {
		t.Fatalf("completed session state = %q, want stopped (poll fallback)", node.State)
	}
	if node.ProgressReportedAt != 0 || node.ProgressPercent != nil || node.RemainingSeconds != nil || node.ProgressRemindedAt != 0 {
		t.Fatalf("completed session progress not cleared: %+v", node)
	}
}

// TestScanProgressRemindersOnceUsesEstimateDeadline asserts the estimate
// branch: when the agent's own A+B deadline passes (and no reminder was sent
// after that report), the prompt fires even though C+D has not elapsed; the
// reminder then suppresses the still-expired estimate on the next scan.
func TestScanProgressRemindersOnceUsesEstimateDeadline(t *testing.T) {
	sh := sheet.New(5, nil)
	now := time.Now().Unix()
	remindSec := int64(10 * 60)
	sh.UpsertActiveFor("opencode", "root", nil, now-3600)
	// Last reminder 2 minutes ago; the agent reported 110s ago that 150s remain.
	sh.SetProgressRemindedAt("root", now-120)
	sh.UpdateProgress("root", intPtr(30), int64Ptr(150))
	sh.SetProgressReportedAt("root", now-110)

	sender := &fakeRemindSender{}
	if sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 0 {
		t.Fatalf("estimate not yet due: sent = %d, want 0", sent)
	}
	if sent := scanProgressRemindersOnce(sh, sender, now+60, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 1 {
		t.Fatalf("estimate deadline passed: sent = %d, want 1", sent)
	}
	// The send moved C past A, so the still-expired estimate must not re-fire.
	sender.sent = nil
	if sent := scanProgressRemindersOnce(sh, sender, now+61, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 0 || len(sender.sent) != 0 {
		t.Fatalf("expired estimate re-fired after a send: sent=%v (%d)", sender.sent, sent)
	}
}

func TestScanProgressRemindersOnceClearsProgressForNonWorkingState(t *testing.T) {
	sh := sheet.New(5, nil)
	now := time.Now().Unix()
	sh.UpsertActiveFor("opencode", "root", nil, now)
	sh.UpdateProgress("root", intPtr(42), int64Ptr(900))
	sh.SetProgressRemindedAt("root", now)
	findState(t, sh, "root").State = sheet.StateStopped

	sender := &fakeRemindSender{}
	if sent := scanProgressRemindersOnce(sh, sender, now, 10*60, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 0 {
		t.Fatalf("non-working session sent = %d, want 0", sent)
	}
	node := findState(t, sh, "root")
	if node.ProgressRemindedAt != 0 || node.ProgressReportedAt != 0 || node.ProgressPercent != nil || node.RemainingSeconds != nil {
		t.Fatalf("non-working progress was not cleared: %+v", node)
	}

	node.State = sheet.StateWorking
	if sent := scanProgressRemindersOnce(sh, sender, now, 10*60, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 0 {
		t.Fatalf("freshly restored session sent = %d, want 0", sent)
	}
	if c := findState(t, sh, "root").ProgressRemindedAt; c != now {
		t.Fatalf("restored session C = %d, want %d (initialized)", c, now)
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
