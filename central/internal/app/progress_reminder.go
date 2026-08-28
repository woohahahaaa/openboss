// Progress-reminder subsystem (EYE/_design/progress-report.md §3): a periodic
// scan that reminds running MAIN sessions (no parent) to report progress via
// boss_progress when they have been silent for the configured interval.
// Reminders reuse the quiet-reminder send path (send.message type=reminder),
// so the eye-side duplicate guard and echo suppression behave identically.
package app

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/activitylog"
	"github.com/woohahahaaa/wogo/central/internal/config"
	"github.com/woohahahaaa/wogo/central/internal/reminder"
	"github.com/woohahahaaa/wogo/central/internal/sheet"
)

// progressReminderScanSec is the wall-clock interval between progress-reminder
// scans. Far below the 10-minute reminder cadence so sends are timely.
const progressReminderScanSec = 30

// runProgressReminders is the periodic scan loop. It respects the global
// monitoring gate: while the switch is off, progress reminders are not sent.
func runProgressReminders(ctx context.Context, sh *sheet.Sheet, sender reminder.Sender, cfg config.Config, sessLog *EventLog, rtStore reminder.DecisionRecorder, monitorEnabled func() bool, logf func(string, ...any)) {
	ticker := time.NewTicker(progressReminderScanSec * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		if monitorEnabled != nil && !monitorEnabled() {
			continue
		}
		scanProgressRemindersOnce(sh, sender, time.Now().Unix(), int64(cfg.ProgressReportRemindMin)*60, cfg.ProgressReportText, sessLog, cfg.ReminderLimit, rtStore, logf)
	}
}

// scanProgressRemindersOnce performs one full evaluation pass and returns how
// many progress reminders were sent. Exposed for tests.
//
// Eligibility, re-checked at scan time (progress-report.md §3):
//   - the session is a root (main) session — subagent sessions never report,
//     and child nodes are not scanned at all;
//   - the session is running or running subagents (sending to a stopped or
//     sick session is pointless);
//   - the session has reported at least once (nothing to remind about yet);
//   - no report arrived within the interval;
//   - the last reminder is older than the interval (10-minute cadence).
func scanProgressRemindersOnce(sh *sheet.Sheet, sender reminder.Sender, now, remindSec int64, tpl string, sessLog *EventLog, reminderLimit int, rtStore reminder.DecisionRecorder, logf func(string, ...any)) int {
	if remindSec <= 0 {
		return 0
	}
	sent := 0
	for _, root := range sh.SnapshotRoots() {
		switch root.State {
		case sheet.StateRunning, sheet.StateSubsessionRunning:
		default:
			continue
		}
		if root.ProgressReportedAt == 0 {
			continue
		}
		if now-root.ProgressReportedAt < remindSec {
			continue
		}
		if root.ProgressRemindedAt > 0 && now-root.ProgressRemindedAt < remindSec {
			continue
		}
		text := renderProgressText(tpl, remindSec, root.ProgressPercent, root.ProgressReportedAt, now)
		sendCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		err := sender.SendRemind(sendCtx, root.SessionID, text, now+remindSec)
		cancel()
		if err != nil {
			if logf != nil {
				logf("progress reminder %s: send failed: %v", root.SessionID, err)
			}
			continue
		}
		sh.SetProgressRemindedAt(root.SessionID, now)
		minutes := remindSec / 60
		recordSessionActivity(sessLog, sh, reminderLimit, root.SessionID, activitylog.ActionSendReminding,
			fmt.Sprintf("进度汇报提醒：已 %d 分钟未上报进度", minutes))
		if rtStore != nil {
			rtStore.Add("", root.SessionID, "progress_remind_sent", fmt.Sprintf("interval=%dmin", minutes))
		}
		sent++
	}
	return sent
}

// renderProgressText renders the progress-report prompt. %min goes through the
// shared reminder renderer; the progress-context placeholders are then
// substituted — %last_pct (last reported percent), %last_at (last report
// HH:MM) and %now (current HH:MM) — so the agent can estimate the delta since
// its last report before reporting again.
func renderProgressText(tpl string, remindSec int64, lastPct int, lastAt, now int64) string {
	text := reminder.ReminderText(tpl, int(remindSec), 0, 1, "")
	clock := func(unix int64) string {
		return time.Unix(unix, 0).Format("15:04")
	}
	text = strings.ReplaceAll(text, "%last_pct", strconv.Itoa(lastPct))
	text = strings.ReplaceAll(text, "%last_at", clock(lastAt))
	text = strings.ReplaceAll(text, "%now", clock(now))
	return text
}
