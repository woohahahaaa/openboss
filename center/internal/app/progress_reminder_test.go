package app

import (
	"testing"
	"time"
)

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
