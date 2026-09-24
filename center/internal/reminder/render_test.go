package reminder

import (
	"strings"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/config"
)

// TestRenderCustomReminderFromConfigTemplate verifies the end-to-end flow: the
// template is loaded from the shared config table, a custom user-edited
// template is rendered with embedded newlines preserved, and an empty template
// falls back to the canonical wording. This is what the TUI editor writes to
// disk; reminder.ReminderText consumes it on the next quiet cycle.
func TestRenderCustomReminderFromConfigTemplate(t *testing.T) {
	cases := []struct {
		name     string
		tpl      string
		wantSubs []string // substrings the rendered text must contain
	}{
		{
			name: "default-from-disk",
			tpl:  config.EmbeddedReminderText(),
			wantSubs: []string{
				"made no real progress for 240 seconds",
				"This is reminder 2/5",
			},
		},
		{
			name: "sheet-key-placeholders",
			tpl:  "[OpenBoss]\n会话已静默 %quietSeconds 秒，这是第 %reminderedCount/%max 次提醒。",
			wantSubs: []string{
				"会话已静默 240 秒",
				"第 2/5 次提醒",
			},
		},
		{
			name: "user-edited-shorter",
			tpl:  "[OpenBoss]\n会话 %min 分钟没动静了，快看第 %cnt/%max 次提醒。\n—— 任务完了就调 boss_stop。",
			wantSubs: []string{
				"[OpenBoss]",
				"会话 4 分钟没动静了", // 240s / 60 = 4 minutes
				"第 2/5 次提醒",
				"任务完了就调 boss_stop",
			},
		},
		{
			name: "multi-line-without-placeholders",
			tpl:  "第一行\n第二行\n第三行",
			wantSubs: []string{
				"第一行",
				"第二行",
				"第三行",
			},
		},
		{
			name: "english-with-aborted-list",
			tpl:  "[OpenBoss]\n\nThe current task has made no real progress for %min minutes.\nThis is reminder %cnt/%max. Sessions aborted in this round: %abort.",
			wantSubs: []string{
				"[OpenBoss]",
				"no real progress for 4 minutes",
				"reminder 2/5",
				"Sessions aborted in this round: ses_a, ses_b",
			},
		},
		{
			name: "english-empty-aborted-falls-back-to-none",
			tpl:  "[OpenBoss]\nAborted: %abort.",
			wantSubs: []string{
				"[OpenBoss]",
				"Aborted: none.",
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			aborted := "ses_a, ses_b"
			if tc.name == "english-empty-aborted-falls-back-to-none" {
				aborted = ""
			}
			got := ReminderText(tc.tpl, 240, 2, 5, aborted)
			for _, w := range tc.wantSubs {
				if !strings.Contains(got, w) {
					t.Errorf("rendered text missing %q\n--- got ---\n%s\n-----------", w, got)
				}
			}
		})
	}
}
