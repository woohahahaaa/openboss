package poller

import (
	"context"
	"sync"
	"testing"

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

// seedActive replaced the deleted activity writer in fixtures: it wires the
// node chain through the live state-neutral observer and stamps the activity
// clock (the observer itself never moves it). The canvas-written lifecycle
// class is stamped too — production rows get it from the canvas's working
// 写入值, and every class reader (poller deadline filter, frozen recompute)
// reads only the stored class.
func seedActive(s *sheet.Sheet, id string, ancestors []string, now int64) {
	n := s.EnsureNodeForHost("", "", id, ancestors)
	if n != nil {
		n.StateClass = sheet.StateClassActive
	}
	s.SetLastActivityAt(id, now)
	for _, a := range ancestors {
		if a == "" || a == id {
			break
		}
		s.SetLastActivityAt(a, now)
	}
}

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
	seedActive(s, "parent", nil, 1000)
	seedActive(s, "child", []string{"parent"}, 1001)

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

// TestPollOnceCanvasTakeoverDoesNotTouchDerivedFields asserts the poller no
// longer runs any built-in reconciliation: the parent's State and Frozen stay
// exactly as the canvas left them (the drawn flow owns both).
func TestPollOnceCanvasTakeoverDoesNotTouchDerivedFields(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return fixedNow })
	seedActive(s, "parent", nil, fixedNow)
	seedActive(s, "child", []string{"parent"}, fixedNow+10)
	// 画布写下的父亲元组：Go 创建行不再写状态，这条断言要验的是 pollOnce 不碰它。
	if parent, ok := s.Find("parent"); ok {
		parent.State = "working"
		parent.StateClass = sheet.StateClassActive
	}

	enq := &fakeEnqueuer{}
	p := New(s, &fakeEye{connected: true}, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5}, nil, enq, nil)
	p.SetCanvasEvaluator(func(string) error { return nil })

	p.pollOnce(context.Background())

	parent, _ := s.Find("parent")
	if parent.State != "working" {
		t.Fatalf("pollOnce must leave parent state to the canvas, got %q", parent.State)
	}
	if parent.Frozen {
		t.Fatal("pollOnce must not recompute Frozen any more; the canvas 1s sweep owns it")
	}
}

// TestPollOnceLeavesActivityClocksAlone pins the canvas takeover: pollOnce
// never moves LastValidAt itself (the canvas chain stamps activity), not even
// for a frozen parent whose idle age has crossed the quiet threshold.
func TestPollOnceLeavesActivityClocksAlone(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return fixedNow })
	seedActive(s, "parent", nil, fixedNow)
	if n, _ := s.Find("parent"); n != nil {
		n.QuietSeconds = 300
	}
	seedActive(s, "child", []string{"parent"}, fixedNow+10)
	// The canvas owns Frozen now; simulate its write so the poller test proves
	// the value survives a poll cycle untouched.
	if n, _ := s.Find("parent"); n != nil {
		n.Frozen = true
	}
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
	seedActive(s, "quiet", nil, fixedNow)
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
	seedActive(s, "quiet", nil, fixedNow)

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
