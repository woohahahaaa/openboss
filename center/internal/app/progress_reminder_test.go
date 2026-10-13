package app

import (
	"context"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// fakeProgressSender records SendRemind dispatches (progress-gate tests).
type fakeProgressSender struct{ sent int }

func (f *fakeProgressSender) SendRemind(_ context.Context, sessionID, text string, _ int64) error {
	f.sent++
	return nil
}

// TestProgressRemindGateFollowsStateClass 进度提醒的「会话在运行」前置门控读
// 生命周期类别（StateClassValue）：画布改名的状态只要类别是 active/waiting 就
// 照常提醒；sick 无类别（画布 sick 写入值现在会把 active 残留清掉）不提醒；
// 老行（画布还没回填类别）在类别写入前一律不提醒——Go 不再按状态名回落。
func TestProgressRemindGateFollowsStateClass(t *testing.T) {
	tests := []struct {
		name     string
		state    string
		class    string
		wantSent bool
	}{
		{name: "标准 working 带 active 类别", state: "working", class: sheet.StateClassActive, wantSent: true},
		{name: "标准 subsession_working 带 waiting 类别", state: "subsession_working", class: sheet.StateClassWaiting, wantSent: true},
		{name: "改名 active 照常提醒", state: "rolling_now", class: sheet.StateClassActive, wantSent: true},
		{name: "改名 waiting 照常提醒", state: "child_wait", class: sheet.StateClassWaiting, wantSent: true},
		{name: "sick 无类别不提醒", state: "sick", wantSent: false},
		{name: "标准 stopped 带 terminal 类别不提醒", state: "stopped", class: sheet.StateClassTerminal, wantSent: false},
		{name: "terminal 类别的改名状态不提醒", state: "removed", class: sheet.StateClassTerminal, wantSent: false},
		{name: "老行无类别不提醒（等画布回填）", state: "working", wantSent: false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			sh := sheet.New(5, nil)
			sh.EnsureNodeForHost("opencode", "h1", "S", nil)
			root, ok := sh.Find("S")
			if !ok {
				t.Fatal("node missing")
			}
			root.State = tt.state
			root.StateClass = tt.class
			sender := &fakeProgressSender{}
			got := progressRemindNodeOnce(sh, sender, root, 1000, 600, "%min", NewEventLog(), 10, nil, nil, false, nil)
			if tt.wantSent && (got != "" || sender.sent != 1) {
				t.Fatalf("应发送，却跳过（%q）或未达 1 次：sent=%d", got, sender.sent)
			}
			if !tt.wantSent && (got == "" || sender.sent != 0) {
				t.Fatalf("应跳过，却发送：got=%q sent=%d", got, sender.sent)
			}
		})
	}
}

// int64Ptr is the shared *int64 constructor used by several app tests.
func int64Ptr(v int64) *int64 { return &v }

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
