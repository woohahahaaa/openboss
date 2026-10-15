package base

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// TestSnapshotNodeQuietDue 钉住静默到期的派生字段：按该行自己的 QuietSeconds
// 现算——活动时间与上次提醒都满阈值才到期（从未提醒 = 冷却早已过）；阈值
// <=0（含从未写入的空值）是非法数据 → 恒 false，本轮不执行，等画布把默认值
// 写进表后再判。
func TestSnapshotNodeQuietDue(t *testing.T) {
	now := time.Date(2026, 1, 2, 9, 0, 0, 0, time.UTC)
	nowUnix := now.Unix()
	SetNowFn(func() time.Time { return now })
	defer SetNowFn(nil)

	cases := []struct {
		name       string
		quiet      int
		lastValid  int64
		remindedAt int64
		want       bool
	}{
		{"活动未满阈值", 300, nowUnix - 299, 0, false},
		{"活动满阈值且从未提醒", 300, nowUnix - 300, 0, true},
		{"活动满阈值但提醒冷却未到", 300, nowUnix - 600, nowUnix - 299, false},
		{"冷却满阈值再到期", 300, nowUnix - 600, nowUnix - 300, true},
		{"阈值为空（0）不执行", 0, nowUnix - 100000, 0, false},
		{"阈值为负（非法）不执行", -5, nowUnix - 100000, 0, false},
		{"从未活动不执行", 300, 0, 0, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			n := &sheet.Node{
				SessionID:      "S",
				QuietSeconds:   tc.quiet,
				LastValidAt:    tc.lastValid,
				LastRemindedAt: tc.remindedAt,
			}
			if got := SnapshotNode(n)["quietDue"]; got != tc.want {
				t.Fatalf("quietDue = %v, want %v（quiet=%d lastValid=%d remindedAt=%d）",
					got, tc.want, tc.quiet, tc.lastValid, tc.remindedAt)
			}
		})
	}
}

// TestSnapshotNodeQuietDeadlineDue 钉住静默截止的派生字段：按该行自己的
// QuietSeconds 现算——活动时间满阈值即「截止到点」，与提醒冷却无关（冷却由
// quietDue 把关）；阈值 <=0（含从未写入的空值）是非法数据 → 恒 false。
func TestSnapshotNodeQuietDeadlineDue(t *testing.T) {
	now := time.Date(2026, 1, 2, 9, 0, 0, 0, time.UTC)
	nowUnix := now.Unix()
	SetNowFn(func() time.Time { return now })
	defer SetNowFn(nil)

	cases := []struct {
		name       string
		quiet      int
		lastValid  int64
		remindedAt int64
		want       bool
	}{
		{"活动未满阈值", 300, nowUnix - 299, 0, false},
		{"活动满阈值", 300, nowUnix - 300, 0, true},
		{"冷却未到仍是截止到点（不含冷却）", 300, nowUnix - 600, nowUnix - 299, true},
		{"冷却满阈值", 300, nowUnix - 600, nowUnix - 300, true},
		{"阈值为空（0）不执行", 0, nowUnix - 100000, 0, false},
		{"阈值为负（非法）不执行", -5, nowUnix - 100000, 0, false},
		{"从未活动不执行", 300, 0, 0, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			n := &sheet.Node{
				SessionID:      "S",
				QuietSeconds:   tc.quiet,
				LastValidAt:    tc.lastValid,
				LastRemindedAt: tc.remindedAt,
			}
			snap := SnapshotNode(n)
			if got := snap["quietDeadlineDue"]; got != tc.want {
				t.Fatalf("quietDeadlineDue = %v, want %v（quiet=%d lastValid=%d remindedAt=%d）",
					got, tc.want, tc.quiet, tc.lastValid, tc.remindedAt)
			}
			// quietDue（截止 + 冷却）必然蕴含截止：quietDue=true 时截止必为 true。
			if snap["quietDue"] == true && snap["quietDeadlineDue"] != true {
				t.Fatalf("quietDue=true 时 quietDeadlineDue 必须为 true（quiet=%d）", tc.quiet)
			}
		})
	}
}
