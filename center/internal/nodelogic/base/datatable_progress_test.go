package base

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/config"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// TestSnapshotNodeProgressRemindDue 钉住进度提醒到期的派生字段：距「上次汇报
// 或上次提醒」中较晚者满配置间隔才到期——汇报新鲜不打扰、提醒后按间隔重复、
// 从未汇报的会话由画布 remindUnset 分支写下的锚点按间隔心跳。
func TestSnapshotNodeProgressRemindDue(t *testing.T) {
	now := time.Date(2026, 1, 2, 9, 0, 0, 0, time.UTC)
	nowUnix := now.Unix()
	SetNowFn(func() time.Time { return now })
	defer SetNowFn(nil)
	SetProgressRemindSec(600)
	defer SetProgressRemindSec(0)

	cases := []struct {
		name       string
		reportedAt int64
		remindedAt int64
		want       bool
	}{
		{"从未汇报且还没锚点", 0, 0, false},
		{"从未汇报，锚点未满间隔", 0, nowUnix - 599, false},
		{"从未汇报，锚点满间隔", 0, nowUnix - 600, true},
		{"刚汇报过", nowUnix - 5, nowUnix - 5000, false},
		{"汇报未满间隔", nowUnix - 599, 0, false},
		{"汇报满间隔", nowUnix - 600, 0, true},
		{"提醒在汇报之后，未满间隔", nowUnix - 5000, nowUnix - 599, false},
		{"提醒在汇报之后，满间隔再到期", nowUnix - 5000, nowUnix - 600, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			n := &sheet.Node{
				SessionID:          "S",
				ProgressReportedAt: tc.reportedAt,
				ProgressRemindedAt: tc.remindedAt,
			}
			if got := SnapshotNode(n)["progressRemindDue"]; got != tc.want {
				t.Fatalf("progressRemindDue = %v, want %v（A=%d D=%d）", got, tc.want, tc.reportedAt, tc.remindedAt)
			}
		})
	}
}

// TestProgressRemindSecDefault 源码默认与配置默认一致，且 <=0 恢复默认。
func TestProgressRemindSecDefault(t *testing.T) {
	SetProgressRemindSec(0)
	defer SetProgressRemindSec(0)
	want := int64(config.DefaultProgressReportRemindMin) * 60
	if got := ProgressRemindSec(); got != want {
		t.Fatalf("默认间隔 = %d, want %d", got, want)
	}
	SetProgressRemindSec(90)
	if got := ProgressRemindSec(); got != 90 {
		t.Fatalf("设置后 = %d, want 90", got)
	}
	SetProgressRemindSec(0)
	if got := ProgressRemindSec(); got != want {
		t.Fatalf("复位后 = %d, want %d", got, want)
	}
}
