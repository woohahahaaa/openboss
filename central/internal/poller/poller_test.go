package poller

import (
	"context"
	"testing"

	"github.com/woohahahaaa/wogo/central/internal/protocol"
	"github.com/woohahahaaa/wogo/central/internal/sheet"
)

// fakeBridge is the minimum BridgeAPI the poller needs: a configurable
// "connected" flag and a hookable session getter.
type fakeBridge struct {
	connected bool
}

func (b *fakeBridge) IsConnected() bool { return b.connected }
func (b *fakeBridge) RequestSessionList(_ context.Context) ([]protocol.OCSession, error) {
	return nil, nil
}
func (b *fakeBridge) RequestSessionGet(_ context.Context, _, id string) (*protocol.OCSession, error) {
	return &protocol.OCSession{ID: id, Title: id}, nil
}
func (b *fakeBridge) RequestStatus(_ context.Context) (*protocol.OCStatus, error) {
	return nil, nil
}

// fakeEnqueuer records every node handed to it by the poller.
type fakeEnqueuer struct {
	ids []string
}

func (e *fakeEnqueuer) Enqueue(n *sheet.Node) { e.ids = append(e.ids, n.SessionID) }
func (e *fakeEnqueuer) Notify()               {}

// TestPollOnceFrozenParentClockPaused asserts that a parent whose clock is
// frozen is left alone by the poller: its lastActivityAgo is not incremented
// and it is never handed to the reminder queue, even when its idle age has
// already crossed the quiet threshold.
func TestPollOnceFrozenParentClockPaused(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil) // 5 min default quiet → 300 s
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("parent", nil, fixedNow)
	s.UpsertActive("child", []string{"parent"}, fixedNow+10)
	s.RecomputeFrozen()
	parent, _ := s.Find("parent")
	if !parent.Frozen {
		t.Fatal("precondition: parent should be frozen")
	}
	// lastActivityAt drives ageOf(n, now) inside the poller, so anchor it
	// to fixedNow-300 to start the parent at the quiet threshold.
	s.SetLastActivityAt("parent", fixedNow-300)

	enq := &fakeEnqueuer{}
	p := &Poller{
		sheet:     s,
		bridge:    &fakeBridge{connected: true},
		enqueuer:  enq,
		overrides: nil,
		cfg:       PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, PauseGraceMin: 5},
		logf:      func(string, ...interface{}) {},
	}
	p.pollOnce(context.Background())

	if got := parent.LastActivityAgo; got != 300 {
		t.Fatalf("frozen parent lastActivityAgo = %d, want unchanged (300)", got)
	}
	if got := len(enq.ids); got != 0 {
		t.Fatalf("frozen parent must not be enqueued; got %v", enq.ids)
	}
}

// TestPollOnceUnfrozenParentAccumulates asserts the same scenario without
// the freeze: the parent's clock ticks forward and the poller hands the
// quiet leaf to the reminder queue.
func TestPollOnceUnfrozenParentAccumulates(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("parent", nil, fixedNow)
	s.RecomputeFrozen()
	s.SetLastActivityAt("parent", fixedNow-300)

	enq := &fakeEnqueuer{}
	p := &Poller{
		sheet:     s,
		bridge:    &fakeBridge{connected: true},
		enqueuer:  enq,
		overrides: nil,
		cfg:       PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, PauseGraceMin: 5},
		logf:      func(string, ...interface{}) {},
	}
	// Walk the snapshot clone the test holds; WalkAndEnqueue mutates the
	// clone in place, so the assertion reads back from the same tree.
	snap := s.Snapshot()
	for _, root := range snap {
		p.WalkAndEnqueue(root)
	}

	if got := snap[0].LastActivityAgo; got != 330 {
		t.Fatalf("unfrozen parent lastActivityAgo = %d, want 330", got)
	}
	if len(enq.ids) != 1 || enq.ids[0] != "parent" {
		t.Fatalf("expected parent enqueued, got %v", enq.ids)
	}
}

// TestPollOnceFrozenParentChildStillEnqueued asserts that a frozen parent's
// leaf child is processed normally — only the parent is frozen, not its
// subtree. The child still ticks its clock and is handed to the queue when
// its quiet threshold elapses.
func TestPollOnceFrozenParentChildStillEnqueued(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("parent", nil, fixedNow)
	s.UpsertActive("child", []string{"parent"}, fixedNow+10)
	s.RecomputeFrozen()
	s.SetLastActivityAt("child", fixedNow-300)

	enq := &fakeEnqueuer{}
	p := &Poller{
		sheet:     s,
		bridge:    &fakeBridge{connected: true},
		enqueuer:  enq,
		overrides: nil,
		cfg:       PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, PauseGraceMin: 5},
		logf:      func(string, ...interface{}) {},
	}
	// Snapshot is cloned (cloneNode); walkAndEnqueue mutates the clone in
	// place, not the live sheet — read back from the snapshot we walked.
	snap := s.Snapshot()
	for _, root := range snap {
		p.WalkAndEnqueue(root)
	}
	if got := snap[0].Children[0].LastActivityAgo; got != 330 {
		t.Fatalf("child lastActivityAgo = %d, want 330 (subtree unaffected)", got)
	}
	if len(enq.ids) != 1 || enq.ids[0] != "child" {
		t.Fatalf("expected child enqueued, got %v", enq.ids)
	}
}

func TestWalkAndEnqueueSkipsSickNode(t *testing.T) {
	s := sheet.New(5, nil)
	s.UpsertActive("sick", nil, 1000)
	s.MarkSick("sick", 2000)
	n, _ := s.Find("sick")
	n.LastActivityAgo = 300

	enq := &fakeEnqueuer{}
	p := &Poller{
		sheet:    s,
		enqueuer: enq,
		cfg:      PollerCfg{PollIntervalSec: 30, ReminderLimit: 5, PauseGraceMin: 5},
		logf:     func(string, ...interface{}) {},
	}
	p.WalkAndEnqueue(n)

	if n.LastActivityAgo != 300 {
		t.Fatalf("sick node lastActivityAgo=%d, want unchanged 300", n.LastActivityAgo)
	}
	if len(enq.ids) != 0 {
		t.Fatalf("sick node must not be enqueued, got %v", enq.ids)
	}
}
