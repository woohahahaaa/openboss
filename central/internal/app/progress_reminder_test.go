package app

import (
	"context"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/sheet"
)

type fakeRemindSender struct {
	sent []string
}

func (f *fakeRemindSender) SendRemind(_ context.Context, sessionID, _ string, _ int64) error {
	f.sent = append(f.sent, sessionID)
	return nil
}

func (f *fakeRemindSender) SendAbort(context.Context, string) error { return nil }

// TestScanProgressRemindersOnceCoversEligibleRoots asserts the eligibility
// matrix of the progress-reminder scan: only root sessions that are running
// (or running subagents), have reported at least once, and have been silent
// for the full interval are reminded; a second scan never re-reminds.
func TestScanProgressRemindersOnceCoversEligibleRoots(t *testing.T) {
	sh := sheet.New(5, nil)
	now := time.Now().Unix()
	remindSec := int64(10 * 60)
	mk := func(id string, state string, reportedAgo int64) int64 {
		created := sh.UpsertActiveFor("opencode", id, nil, now-3600)
		if node, ok := sh.Find(id); ok {
			node.State = state
			_ = created
			if reportedAgo >= 0 {
				sh.SetProgressReportedAt(id, now-reportedAgo)
			}
		}
		return 0
	}
	mk("root-due-running", sheet.StateRunning, 11*60)
	mk("root-due-subsession", sheet.StateSubsessionRunning, 11*60)
	mk("root-fresh", sheet.StateRunning, 5*60)
	mk("root-never-reported", sheet.StateRunning, -1)
	mk("root-stopped", sheet.StateStopped, 11*60)

	// A child (subagent) session, even when due and running, is never scanned.
	sh.UpsertActiveFor("opencode", "child-due", []string{"root-due-running"}, now-3600)
	if node, ok := sh.Find("child-due"); ok {
		node.State = sheet.StateRunning
		sh.SetProgressReportedAt("child-due", now-11*60)
	}

	sender := &fakeRemindSender{}
	sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil)
	if sent != 2 {
		t.Fatalf("sent = %d, want 2", sent)
	}
	for _, want := range []string{"root-due-running", "root-due-subsession"} {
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

	// Immediately after, a second scan must not re-remind due sessions.
	sender.sent = nil
	if again := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); again != 0 || len(sender.sent) != 0 {
		t.Fatalf("second scan sent=%v (count %d), want none", sender.sent, again)
	}
}

// TestScanProgressRemindersOnceResetsCadenceOnReport asserts that a fresh
// progress report restarts the remind cadence even when a reminder was sent.
func TestScanProgressRemindersOnceResetsCadenceOnReport(t *testing.T) {
	sh := sheet.New(5, nil)
	now := time.Now().Unix()
	remindSec := int64(10 * 60)
	sh.UpsertActiveFor("opencode", "root", nil, now-3600)
	if node, ok := sh.Find("root"); ok {
		node.State = sheet.StateRunning
	}
	sh.SetProgressReportedAt("root", now-11*60)

	sender := &fakeRemindSender{}
	if sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 1 {
		t.Fatalf("first scan sent = %d, want 1", sent)
	}

	// The agent reports now: the reminder clock restarts from the report.
	sh.UpdateProgress("root", 60, 300)
	if sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 0 {
		t.Fatalf("scan right after a fresh report sent = %d, want 0", sent)
	}
	if sent := scanProgressRemindersOnce(sh, sender, now+11*60, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 1 {
		t.Fatalf("scan after another interval elapsed sent = %d, want 1", sent)
	}
}

// TestScanProgressRemindersOnceNoProgressRestartsClock asserts that a
// noProgress opt-out report restarts the reminder clock exactly like a real
// progress report: no reminder right after it, one after the interval.
func TestScanProgressRemindersOnceNoProgressRestartsClock(t *testing.T) {
	sh := sheet.New(5, nil)
	now := time.Now().Unix()
	remindSec := int64(10 * 60)
	sh.UpsertActiveFor("opencode", "root", nil, now-3600)
	if node, ok := sh.Find("root"); ok {
		node.State = sheet.StateRunning
	}
	sh.SetProgressReportedAt("root", now-11*60)

	sender := &fakeRemindSender{}
	if sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 1 {
		t.Fatalf("pre-skip scan sent = %d, want 1", sent)
	}

	sh.SkipProgress("root")
	if sent := scanProgressRemindersOnce(sh, sender, now, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 0 {
		t.Fatalf("scan right after noProgress sent = %d, want 0", sent)
	}
	if sent := scanProgressRemindersOnce(sh, sender, now+11*60, remindSec, "[openboss] %min", NewEventLog(), 10, nil, nil); sent != 1 {
		t.Fatalf("scan after interval since noProgress sent = %d, want 1", sent)
	}
}

// TestRenderProgressTextSubstitutesContext asserts the progress prompt's
// context placeholders: %last_pct (last reported percent), %last_at (last
// report HH:MM) and %now (current HH:MM) are substituted around the shared
// %min rendering.
func TestRenderProgressTextSubstitutesContext(t *testing.T) {
	base := time.Date(2026, 1, 2, 9, 4, 0, 0, time.Local)
	now := base.Add(37 * time.Minute)
	got := renderProgressText(
		"[openboss] %min min; last %last_pct at %last_at; now %now",
		10*60, 42, base.Unix(), now.Unix(),
	)
	want := "[openboss] 10 min; last 42 at " + base.Format("15:04") + "; now " + now.Format("15:04")
	if got != want {
		t.Fatalf("renderProgressText = %q, want %q", got, want)
	}
}
