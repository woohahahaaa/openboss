// Progress-reminder subsystem (EYE/_design/progress-report.md §3): a periodic
// scan that reminds working MAIN sessions (no parent) to report progress via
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

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/config"
	"github.com/woohahahaaa/wogo/center/internal/reminder"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// progressReminderScanSec is the wall-clock interval between progress-reminder
// scans. Far below the 10-minute reminder cadence so sends are timely.
const progressReminderScanSec = 30

// runProgressReminders is the periodic scan loop. It respects the global
// monitoring gate: while the switch is off, progress reminders are not sent.
// loadConfig is called once per scan so updates to the on-disk config (via
// the /api/config or /api/config/reset endpoints) take effect on the next
// scan without restarting Center.
//
// canvasActive, when non-nil, reports whether the drawn entry-3 topology owns
// the reminder decision (定时器(周期秒=1) present). While it does, this scan
// stands down entirely so the canvas's progress branch is the only sender —
// otherwise every prompt would be sent twice.
func runProgressReminders(ctx context.Context, sh *sheet.Sheet, sender reminder.Sender, loadConfig func() (config.Config, error), sessLog *EventLog, rtStore reminder.DecisionRecorder, monitorEnabled func() bool, canvasActive func() bool, logf func(string, ...any)) {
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
		if canvasActive != nil && canvasActive() {
			continue
		}
		cfg, err := loadConfig()
		if err != nil {
			logf("progress reminder: reload config: %v", err)
			continue
		}
		scanProgressRemindersOnce(sh, sender, time.Now().Unix(), int64(cfg.ProgressReportRemindMin)*60, cfg.ProgressReportText, sessLog, config.DefaultReminderLimit, rtStore, logf)
	}
}

// scanProgressRemindersOnce performs one full evaluation pass and returns how
// many progress reminders were sent. Exposed for tests.
func scanProgressRemindersOnce(sh *sheet.Sheet, sender reminder.Sender, now, remindSec int64, tpl string, sessLog *EventLog, reminderLimit int, rtStore reminder.DecisionRecorder, logf func(string, ...any)) int {
	if remindSec <= 0 {
		return 0
	}
	sent := 0
	for _, root := range sh.SnapshotRoots() {
		if progressRemindNodeOnce(sh, sender, root, now, remindSec, tpl, sessLog, reminderLimit, rtStore, logf, true) == "" {
			sent++
		}
	}
	return sent
}

// progressRemindNodeOnce evaluates one root session for a progress reminder.
// Shared by the periodic scan and the manual /api/session/test/remind trigger
// so a manual send performs exactly the automatic path's send plus the same
// sheet/activity mutations (anchor touch, activity + decision records, the
// 100%-progress auto-stop). With respectCadence (periodic scan) the reminder
// only fires after the configured interval; a manual trigger passes false to
// fire on demand. Returns a short skip reason, or "" when the reminder was
// sent.
func progressRemindNodeOnce(sh *sheet.Sheet, sender reminder.Sender, root *sheet.Node, now, remindSec int64, tpl string, sessLog *EventLog, reminderLimit int, rtStore reminder.DecisionRecorder, logf func(string, ...any), respectCadence bool) string {
	// Eligibility, re-checked at scan time:
	//   - the session is a root (main) session — subagent sessions never
	//     report, and child nodes are not scanned at all;
	//   - the session is working or working subagents (sending to a stopped
	//     or sick session is pointless).
	if root.State != sheet.StateWorking && root.State != sheet.StateSubsessionWorking {
		sh.ClearProgress(root.SessionID)
		return "会话未在运行"
	}
	// 100% progress or 0s remaining means the task is done: apply the same
	// stop rule as the canvas (live child → subsession_working, otherwise
	// stopped) and clear the four progress fields. Completed sessions are
	// never prompted again.
	if (root.ProgressPercent != nil && *root.ProgressPercent >= 100) ||
		(root.RemainingSeconds != nil && *root.RemainingSeconds <= 0) {
		sh.StopOrSubsession(root.SessionID, now)
		sh.ClearProgress(root.SessionID)
		recordSessionActivity(sessLog, sh, reminderLimit, root.SessionID, activitylog.ActionSessionStopped,
			"轮询发现任务已 100% / 剩余 0 秒：自动按停止处理")
		return "任务已完成，会话已自动处理"
	}
	// C (last progress-reminder time) empty → initialize to now; the first
	// prompt then waits one full interval. Only live sessions are initialized.
	prevReminded := root.ProgressRemindedAt
	if prevReminded == 0 {
		sh.SetProgressRemindedAt(root.SessionID, now)
	}
	// Due when either the agent's own estimate has expired (A+B ≤ N, and no
	// reminder has been sent since that report) or the interval since the
	// last reminder has elapsed (C+D ≤ N). Without a report time only the
	// interval branch applies.
	due := false
	if root.ProgressReportedAt > 0 && root.RemainingSeconds != nil &&
		root.ProgressReportedAt+*root.RemainingSeconds <= now &&
		prevReminded < root.ProgressReportedAt {
		due = true
	}
	if prevReminded > 0 && now-prevReminded >= remindSec {
		due = true
	}
	if respectCadence && !due {
		return "未到提醒间隔"
	}
	var lastPct int
	if root.ProgressPercent != nil {
		lastPct = *root.ProgressPercent
	}
	text := renderProgressText(tpl, remindSec, lastPct, root.ProgressReportedAt, now)
	sendCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	err := sender.SendRemind(sendCtx, root.SessionID, text, now+remindSec)
	cancel()
	if err != nil {
		if logf != nil {
			logf("progress reminder %s: send failed: %v", root.SessionID, err)
		}
		return fmt.Sprintf("发送失败: %v", err)
	}
	sh.SetProgressRemindedAt(root.SessionID, now)
	minutes := remindSec / 60
	recordSessionActivity(sessLog, sh, reminderLimit, root.SessionID, activitylog.ActionSendReminding,
		fmt.Sprintf("进度汇报提醒：已 %d 分钟无进度交互", minutes))
	if rtStore != nil {
		rtStore.AppendDecision("", root.SessionID, "progress_remind_sent", fmt.Sprintf("interval=%dmin", minutes))
	}
	return ""
}

// renderProgressText renders the progress-report prompt. %min goes through the
// shared reminder renderer; the progress-context placeholders are then
// substituted. The canonical names follow the session-activity vocabulary:
// %progressPercent (last reported percent, "--" if never reported),
// %progressReportedAt (last report HH:MM, "not reported yet" if never
// reported) and %progressReportRemindMin (the configured interval in minutes).
// The legacy names %last_pct / %last_at stay supported as aliases; %now
// (current HH:MM) has %currentTime as its canonical spelling. Together they
// let the agent estimate the delta since its last report before reporting
// again.
func renderProgressText(tpl string, remindSec int64, lastPct int, lastAt, now int64) string {
	text := reminder.ReminderText(tpl, int(remindSec), 0, 1)
	clock := func(unix int64) string {
		return time.Unix(unix, 0).Format("15:04")
	}
	pct := strconv.Itoa(lastPct)
	at := clock(lastAt)
	if lastAt <= 0 {
		pct = "--"
		at = "not reported yet"
	}
	minutes := int(remindSec) / 60
	if minutes < 1 {
		minutes = 1
	}
	text = strings.ReplaceAll(text, "%progressPercent", pct)
	text = strings.ReplaceAll(text, "%progressReportedAt", at)
	text = strings.ReplaceAll(text, "%progressReportRemindMin", strconv.Itoa(minutes))
	text = strings.ReplaceAll(text, "%currentTime", clock(now))
	text = strings.ReplaceAll(text, "%last_pct", pct)
	text = strings.ReplaceAll(text, "%last_at", at)
	text = strings.ReplaceAll(text, "%now", clock(now))
	return text
}
