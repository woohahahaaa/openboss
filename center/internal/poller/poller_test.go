package poller

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// fakeEye is the minimum EyeAPI the poller needs: a configurable
// "connected" flag and a hookable session getter.
type fakeEye struct {
	connected bool
	get       func(string) (*protocol.OCSession, error)
	mu        sync.Mutex
	calls     []string
}

func (b *fakeEye) IsConnected() bool { return b.connected }
func (b *fakeEye) RequestSessionGet(_ context.Context, _, id string) (*protocol.OCSession, error) {
	b.mu.Lock()
	b.calls = append(b.calls, id)
	b.mu.Unlock()
	if b.get != nil {
		return b.get(id)
	}
	return &protocol.OCSession{ID: id, Title: id}, nil
}

// fakeEnqueuer records every node handed to it by the poller. The poller no
// longer enqueues directly (the canvas decides), so the list stays empty — it
// is kept to prove the hardcoded enqueue path is gone.
type fakeEnqueuer struct {
	ids []string
}

func (e *fakeEnqueuer) Enqueue(n *sheet.Node) { e.ids = append(e.ids, n.SessionID) }
func (e *fakeEnqueuer) Notify()               {}

// canvasRecorder is a canvas evaluator stub that records which sessions were
// handed to the drawn flow.
type canvasRecorder struct {
	ids []string
}

func (c *canvasRecorder) eval(sessionID string) error {
	c.ids = append(c.ids, sessionID)
	return nil
}

func (c *canvasRecorder) fired(id string) bool {
	for _, got := range c.ids {
		if got == id {
			return true
		}
	}
	return false
}

// TestPollOnceWalksEveryNodeThroughCanvas asserts the poller hands every
// session of the sheet to the canvas evaluator each cycle: the drawn flow owns
// the per-session decision (there is no hardcoded query/decide loop left).
func TestPollOnceWalksEveryNodeThroughCanvas(t *testing.T) {
	s := sheet.New(5, nil)
	s.UpsertActive("parent", nil, 1000)
	s.UpsertActive("child", []string{"parent"}, 1001)

	canvas := &canvasRecorder{}
	p := New(s, &fakeEye{connected: true}, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5}, nil, &fakeEnqueuer{}, nil)
	p.SetCanvasEvaluator(canvas.eval)

	p.pollOnce(context.Background())

	for _, id := range []string{"parent", "child"} {
		if !canvas.fired(id) {
			t.Fatalf("session %s was not handed to the canvas; got %v", id, canvas.ids)
		}
	}
}

// TestPollOnceCanvasTakeoverDoesNotPromoteParentState asserts the poller only
// recomputes Frozen: the parent's State stays exactly as the canvas wrote it,
// so a built-in promotion cannot fight the drawn flow.
func TestPollOnceCanvasTakeoverDoesNotPromoteParentState(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("parent", nil, fixedNow)
	s.UpsertActive("child", []string{"parent"}, fixedNow+10)

	enq := &fakeEnqueuer{}
	p := New(s, &fakeEye{connected: true}, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5}, nil, enq, nil)
	p.SetCanvasEvaluator(func(string) error { return nil })

	p.pollOnce(context.Background())

	parent, _ := s.Find("parent")
	if parent.State != sheet.StateWorking {
		t.Fatalf("pollOnce must leave parent state to the canvas, got %q", parent.State)
	}
	if !parent.Frozen {
		t.Fatal("pollOnce must still recompute Frozen for the parent")
	}
}

// TestPollOnceLeavesActivityClocksAlone pins the canvas takeover: pollOnce
// never moves LastValidAt itself (the canvas chain stamps activity), not even
// for a frozen parent whose idle age has crossed the quiet threshold.
func TestPollOnceLeavesActivityClocksAlone(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("parent", nil, fixedNow)
	if n, _ := s.Find("parent"); n != nil {
		n.QuietSeconds = 300
	}
	s.UpsertActive("child", []string{"parent"}, fixedNow+10)
	if n, _ := s.Find("child"); n != nil {
		n.QuietSeconds = 300
	}
	s.RecomputeFrozenAttrs()
	parent, _ := s.Find("parent")
	if !parent.Frozen {
		t.Fatal("precondition: parent should be frozen")
	}
	s.SetLastActivityAt("parent", fixedNow-300)

	enq := &fakeEnqueuer{}
	p := New(s, &fakeEye{connected: true}, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5}, nil, enq, nil)
	p.SetCanvasEvaluator(func(string) error { return nil })

	p.pollOnce(context.Background())

	if got := parent.LastValidAt; got != fixedNow-300 {
		t.Fatalf("parent clock moved: LastValidAt=%d, want %d", got, fixedNow-300)
	}
	if got := len(enq.ids); got != 0 {
		t.Fatalf("poller must not enqueue directly; got %v", enq.ids)
	}
}

// TestEvaluateSessionGateWhenMonitoringOff asserts the global monitoring
// switch gates the event-driven evaluation path: the canvas is NOT invoked
// while MonitorEnabled reports false.
func TestEvaluateSessionGateWhenMonitoringOff(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("quiet", nil, fixedNow)
	s.SetLastActivityAt("quiet", fixedNow-400)

	canvas := &canvasRecorder{}
	p := New(s, &fakeEye{connected: true}, PollerCfg{
		PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5,
		MonitorEnabled: func() bool { return false },
	}, nil, &fakeEnqueuer{}, nil)
	p.SetCanvasEvaluator(canvas.eval)

	p.EvaluateSession("quiet")

	if len(canvas.ids) != 0 {
		t.Fatalf("monitoring off must not evaluate through the canvas, got %v", canvas.ids)
	}
}

// TestEvaluateSessionEvaluatesThroughCanvas asserts the event-driven path
// hands the mutated session to the drawn flow.
func TestEvaluateSessionEvaluatesThroughCanvas(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("quiet", nil, fixedNow)

	canvas := &canvasRecorder{}
	p := New(s, &fakeEye{connected: true}, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5}, nil, &fakeEnqueuer{}, nil)
	p.SetCanvasEvaluator(canvas.eval)

	p.EvaluateSession("quiet")

	if !canvas.fired("quiet") {
		t.Fatalf("EvaluateSession did not hand the session to the canvas; got %v", canvas.ids)
	}
	p.EvaluateSession("missing") // no-op, must not panic or evaluate
	if len(canvas.ids) != 1 {
		t.Fatalf("unknown session evaluated: %v", canvas.ids)
	}
}

// TestDeadlineFiresWhenQuietThresholdReached asserts the already-past quiet
// deadline triggers the event-driven evaluation immediately (through the
// canvas).
func TestDeadlineFiresWhenQuietThresholdReached(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil) // 5 min quiet -> 300s
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("quiet", nil, fixedNow)
	s.SetLastActivityAt("quiet", fixedNow-400) // idle 400s >= 300s quiet

	canvas := &canvasRecorder{}
	p := New(s, &fakeEye{connected: true}, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5}, nil, &fakeEnqueuer{}, nil)
	p.SetCanvasEvaluator(canvas.eval)
	p.deadlineCh = make(chan struct{}, 1)

	p.fireDeadlines(context.Background())

	if !canvas.fired("quiet") {
		t.Fatalf("deadline-fired session not evaluated; got %v", canvas.ids)
	}
}

// TestDeadlineSkipsFrozenAndNonActiveNodes asserts the deadline filter:
// frozen parents and non-active sessions are skipped, an overdue active leaf
// still fires.
func TestDeadlineSkipsFrozenAndNonWorkingNodes(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(300, nil)
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("parent", nil, fixedNow)
	s.UpsertActive("child", []string{"parent"}, fixedNow)
	s.SetLastActivityAt("child", fixedNow-400)
	s.RecomputeFrozenAttrs()
	// A stopped session with an overdue clock must be skipped too.
	s.UpsertActive("stopped", nil, fixedNow)
	s.Stop("stopped", fixedNow-100)

	canvas := &canvasRecorder{}
	p := New(s, &fakeEye{connected: true}, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5}, nil, &fakeEnqueuer{}, nil)
	p.SetCanvasEvaluator(canvas.eval)
	p.deadlineCh = make(chan struct{}, 1)

	p.fireDeadlines(context.Background())

	if canvas.fired("parent") {
		t.Fatalf("frozen parent was deadline-fired: %v", canvas.ids)
	}
	if canvas.fired("stopped") {
		t.Fatalf("stopped session was deadline-fired: %v", canvas.ids)
	}
	if !canvas.fired("child") {
		t.Fatalf("overdue active child was not deadline-fired: %v", canvas.ids)
	}
}

// TestDeadlineUsesLifecycleClass pins the canvas-owned class filter: a renamed
// state with class terminal is skipped, and the legacy fallback (empty class +
// State=working) still fires exactly like before.
func TestDeadlineUsesLifecycleClass(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("renamed", nil, fixedNow)
	renamed, _ := s.Find("renamed")
	renamed.State = "removed" // renamed on the canvas
	renamed.StateClass = sheet.StateClassTerminal
	renamed.LastValidAt = fixedNow - 400

	s.UpsertActive("legacy", nil, fixedNow)
	legacy, _ := s.Find("legacy")
	// Legacy row: state name only, no class yet (migration fallback).
	legacy.LastValidAt = fixedNow - 400

	canvas := &canvasRecorder{}
	p := New(s, &fakeEye{connected: true}, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5}, nil, &fakeEnqueuer{}, nil)
	p.SetCanvasEvaluator(canvas.eval)
	p.deadlineCh = make(chan struct{}, 1)

	p.fireDeadlines(context.Background())

	if canvas.fired("renamed") {
		t.Fatalf("terminal-class session was deadline-fired: %v", canvas.ids)
	}
	if !canvas.fired("legacy") {
		t.Fatalf("legacy working session (empty class) was not deadline-fired: %v", canvas.ids)
	}
}

// TestPollOnceArmsQuietDeadlineTimer guards the fix for reminders arriving
// only on the next 30s poll tick: pollOnce must re-arm the quiet-deadline
// timer from the freshest sheet state, so a session that turns quiet between
// cycles is evaluated on time instead of 0-30s late.
func TestPollOnceArmsQuietDeadlineTimer(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(300, nil)
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("quiet", nil, fixedNow)
	s.SetLastActivityAt("quiet", fixedNow-400) // idle 400s >= 300s quiet

	p := New(s, &fakeEye{connected: true}, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5}, nil, &fakeEnqueuer{}, nil)

	p.pollOnce(context.Background())

	p.dlMu.Lock()
	timer := p.dlTimer
	p.dlMu.Unlock()
	if timer == nil {
		t.Fatal("pollOnce must arm the quiet-deadline timer, got nil")
	}
	// The deadline is already past, so the timer must be armed to fire
	// immediately and evaluate the session.
	if !timer.Stop() {
		select {
		case <-p.deadlineCh:
		default:
			t.Fatal("deadline timer fired but deadlineCh has no wake-up")
		}
	}
}

// TestRefreshDeadlineDoesNotBusyLoop guards the busy-loop fix: an overdue
// session that is still between enqueue and dispatch must not make
// refreshDeadline arm a zero-delay timer (which would spin at thousands of
// iterations per second). The re-arm must use a bounded delay instead.
func TestRefreshDeadlineDoesNotBusyLoop(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(300, nil) // quiet 300s
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("quiet", nil, fixedNow)
	s.SetLastActivityAt("quiet", fixedNow-400) // idle 400s >= 300s, LastRemindedAt == 0

	p := New(s, &fakeEye{connected: true}, PollerCfg{PollIntervalSec: 30, ReminderLimit: 5, StopGraceMin: 5}, nil, &fakeEnqueuer{}, nil)
	p.deadlineCh = make(chan struct{}, 1)

	// When: the quiet deadline has already passed.
	p.refreshDeadline(time.Now())

	// Then: the timer must NOT fire within a short window (bounded delay, not
	// zero), proving the busy-loop re-arm is gone.
	select {
	case <-p.deadlineCh:
		t.Fatal("busy loop: passed deadline re-armed with zero delay and fired immediately")
	case <-time.After(100 * time.Millisecond):
	}
	p.dlMu.Lock()
	timer := p.dlTimer
	p.dlMu.Unlock()
	if timer == nil {
		t.Fatal("refreshDeadline must arm a bounded timer for an overdue session")
	}
	timer.Stop()
}
