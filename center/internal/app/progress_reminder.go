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
func runProgressReminders(ctx context.Context, sh *sheet.Sheet, sender reminder.Sender, loadConfig func() (config.Config, error), sessLog *EventLog, rtStore reminder.DecisionRecorder, monitorEnabled func() bool, canvasActive func() bool, logf func(string, ...any), devEnabled ...func(agent string) bool) {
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
		scanProgressRemindersOnce(sh, sender, time.Now().Unix(), int64(cfg.ProgressReportRemindMin)*60, cfg.ProgressReportText, sessLog, config.DefaultReminderLimit, rtStore, logf, devEnabled...)
	}
}

// scanProgressRemindersOnce performs one full evaluation pass and returns how
// many progress reminders were sent. Exposed for tests. devEnabled (optional)
// is the dev-build agent gate: while it reports false for a root's agent, the
// root is skipped.
func scanProgressRemindersOnce(sh *sheet.Sheet, sender reminder.Sender, now, remindSec int64, tpl string, sessLog *EventLog, reminderLimit int, rtStore reminder.DecisionRecorder, logf func(string, ...any), devEnabled ...func(agent string) bool) int {
	if remindSec <= 0 {
		return 0
	}
	sent := 0
	for _, root := range sh.SnapshotRoots() {
		if len(devEnabled) > 0 && devEnabled[0] != nil && !devEnabled[0](root.Agent) {
			continue
		}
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
	// Eligibility, re-checked at scan time (progress-report.md §3):
	//   - the session is a root (main) session — subagent sessions never
	//     report, and child nodes are not scanned at all;
	//   - the session is working or working subagents (sending to a stopped
	//     or sick session is pointless);
	//   - the reminder-clock anchor exists (every session entering the sheet
	//     gets one, so never-reported sessions are asked too);
	//   - no progress interaction (report or reminder send) within the
	//     interval (skipped for manual triggers).
	if root.State != sheet.StateWorking && root.State != sheet.StateSubsessionWorking {
		sh.ClearProgress(root.SessionID)
		return "会话未在运行"
	}
	sh.EnsureProgressAnchor(root.SessionID, now)
	// A 100% report means the task is really done: if the poll/send path
	// missed stopping it (e.g. the report landed while another eye was
	// selected), stop it here as the polling fallback. Completed sessions
	// are never prompted again. A skipped session has no percent; a
	// partial report without percent is not 100% by definition.
	if root.ProgressPercent != nil && *root.ProgressPercent >= 100 {
		if root.State != sheet.StateStopped {
			sh.Stop(root.SessionID, now)
			recordSessionActivity(sessLog, sh, reminderLimit, root.SessionID, activitylog.ActionSessionStopped,
				"轮询发现任务进度 100%：自动将任务状态置为 stop")
		}
		return "进度已 100%，会话已自动置为停止"
	}
	wait := remindSec
	if respectCadence {
		// The next prompt fires at the earlier of the reminder interval and
		// the agent's own remaining-time estimate: whichever comes first.
		// A skipped or partial-without-time session has no usable estimate.
		if root.RemainingSeconds != nil && *root.RemainingSeconds > 0 && *root.RemainingSeconds < wait {
			wait = *root.RemainingSeconds
		}
		if root.ProgressAnchorAt == 0 || now-root.ProgressAnchorAt < wait {
			return "未到提醒间隔"
		}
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
	sh.TouchProgressAnchor(root.SessionID, now)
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
