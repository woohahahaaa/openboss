// Progress-reminder helper: rendering the progress prompt. The drawn canvas
// owns progress reminders (the 1s sweep chain's 「判断进度提醒」 condition +
// SendReminder node); the manual /api/session/test/remind trigger runs the
// same sweep, so Go evaluates nothing. Reminders reuse the quiet-reminder
// send path (send.message type=reminder), so the eye-side duplicate guard and
// echo suppression behave identically.
package app

import (
	"strconv"
	"strings"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/reminder"
)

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
