// Progress-reminder helpers: rendering the progress prompt and evaluating one
// root session for a progress reminder. The drawn canvas owns automatic
// progress reminders (the entry-3 progress branch) — the former periodic scan
// fallback is gone; only the manual /api/session/test/remind trigger still
// drives progressRemindNodeOnce directly. Reminders reuse the quiet-reminder
// send path (send.message type=reminder), so the eye-side duplicate guard and
// echo suppression behave identically.
package app

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/reminder"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// progressRemindNodeOnce evaluates one root session for a progress reminder.
// Driven by the manual /api/session/test/remind trigger; the automatic path is
// the canvas's progress branch. With respectCadence=true the reminder only
// fires after the configured interval; the manual trigger passes false to
// fire on demand. Returns a short skip reason, or "" when the reminder was
// sent. stopSession (may be nil) hands a finished session to the drawn
// canvas's boss-stop branch: the canvas owns the state/EndAt write, Go only
// decides that the task is done.
func progressRemindNodeOnce(sh *sheet.Sheet, sender reminder.Sender, root *sheet.Node, now, remindSec int64, tpl string, sessLog *EventLog, reminderLimit int, rtStore reminder.DecisionRecorder, logf func(string, ...any), respectCadence bool, stopSession func(string)) string {
	// Eligibility, re-checked at scan time:
	//   - the session is a root (main) session — subagent sessions never
	//     report, and child nodes are not scanned at all;
	//   - the session is live: active (working) or waiting (working
	//     subagents) — sending to a stopped or sick session is pointless.
	//     Read through the lifecycle class (StateClassValue): a state the
	//     canvas renamed keeps working as long as its class is live, and a row
	//     whose class is still empty is never treated as running — the canvas
	//     1s sweep backfills the class (and Go reads no state name at all).
	if c := root.StateClassValue(); c != sheet.StateClassActive && c != sheet.StateClassWaiting {
		sh.ClearProgress(root.SessionID)
		return "会话未在运行"
	}
	// 100% progress or 0s remaining means the task is done: the state write
	// (stopped, or subsession_working while a live child is still running) is
	// the canvas's boss-stop branch decision, so it is dispatched there and
	// never written by Go. The four progress fields are cleared here so a
	// completed session is never prompted again.
	if (root.ProgressPercent != nil && *root.ProgressPercent >= 100) ||
		(root.RemainingSeconds != nil && *root.RemainingSeconds <= 0) {
		if stopSession != nil {
			stopSession(root.SessionID)
		}
		sh.ClearProgress(root.SessionID)
		recordSessionActivity(sessLog, sh, reminderLimit, root.SessionID, activitylog.ActionSessionStopped,
			"轮询发现任务已 100% / 剩余 0 秒：停止写入交给画布 boss-tool 分支")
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
