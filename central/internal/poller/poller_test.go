package poller

import (
	"context"
	"sync"
	"testing"

	"github.com/woohahahaaa/wogo/central/internal/activitylog"
	"github.com/woohahahaaa/wogo/central/internal/protocol"
	"github.com/woohahahaaa/wogo/central/internal/sheet"
)

// fakeBridge is the minimum BridgeAPI the poller needs: a configurable
// "connected" flag and a hookable session getter.
type fakeBridge struct {
	connected bool
	get       func(string) (*protocol.OCSession, error)
	mu        sync.Mutex
	calls     []string
}

func (b *fakeBridge) IsConnected() bool { return b.connected }
func (b *fakeBridge) RequestSessionList(_ context.Context) ([]protocol.OCSession, error) {
	return nil, nil
}
func (b *fakeBridge) RequestSessionGet(_ context.Context, _, id string) (*protocol.OCSession, error) {
	b.mu.Lock()
	b.calls = append(b.calls, id)
	b.mu.Unlock()
	if b.get != nil {
		return b.get(id)
	}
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
	if parent.State != sheet.StateSubsessionRunning {
		t.Fatalf("parent state = %q, want %q", parent.State, sheet.StateSubsessionRunning)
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

func TestPollerRecordsSubsessionLifecycle_when_running_children_finish(t *testing.T) {
	// Given
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return 1000 })
	s.SetNowFn(func() int64 { return 1000 })
	s.SetNowFn(func() int64 { return 1_000_000 })
	s.UpsertActive("parent", nil, 1_000_000)
	s.UpsertActive("child", []string{"parent"}, 1_000_000)
	activity := activitylog.New()
	p := New(s, &fakeBridge{connected: true, get: func(id string) (*protocol.OCSession, error) {
		return &protocol.OCSession{ID: id}, nil
	}}, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, PauseGraceMin: 5}, nil, &fakeEnqueuer{}, nil)
	p.SetActivityRecorder(activity)

	// When
	p.pollOnce(context.Background())
	s.Pause("child", 1_000_001)
	p.pollOnce(context.Background())

	// Then
	var lifecycle []activitylog.Entry
	for _, entry := range activity.Entries("parent") {
		if entry.Action == activitylog.ActionSubsessionRunning || entry.Action == activitylog.ActionSubsessionFinished {
			lifecycle = append(lifecycle, entry)
		}
	}
	if len(lifecycle) != 2 || lifecycle[0].Action != activitylog.ActionSubsessionRunning || lifecycle[0].Snapshot.State != sheet.StateSubsessionRunning || lifecycle[1].Action != activitylog.ActionSubsessionFinished || lifecycle[1].Snapshot.State != sheet.StateRunning {
		t.Fatalf("parent lifecycle = %#v; want running then finished lifecycle", lifecycle)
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

	if got := snap[0].LastActivityAgo; got != 300 {
		t.Fatalf("unfrozen parent lastActivityAgo = %d, want 300", got)
	}
	if len(enq.ids) != 1 || enq.ids[0] != "parent" {
		t.Fatalf("expected parent enqueued, got %v", enq.ids)
	}
}

func TestWalkAndEnqueueRemindsParentWhenChildrenArePaused(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("parent", nil, fixedNow)
	s.UpsertActive("child", []string{"parent"}, fixedNow)
	s.Pause("child", fixedNow)
	s.RecomputeFrozen()
	s.SetLastActivityAt("parent", fixedNow-300)

	enq := &fakeEnqueuer{}
	p := &Poller{
		sheet:     s,
		enqueuer:  enq,
		overrides: nil,
		cfg:       PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, PauseGraceMin: 5},
		logf:      func(string, ...interface{}) {},
	}

	snap := s.Snapshot()
	p.WalkAndEnqueue(snap[0])

	if len(enq.ids) != 1 || enq.ids[0] != "parent" {
		t.Fatalf("expected paused-child parent enqueued, got %v", enq.ids)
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
	if got := snap[0].Children[0].LastActivityAgo; got != 300 {
		t.Fatalf("child lastActivityAgo = %d, want 300 (subtree unaffected)", got)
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

func TestPollOncePreservesDataOnTransientErrorAndPollsRetainedStates(t *testing.T) {
	// Given
	s := sheet.New(5, nil)
	s.UpsertActive("running", nil, 1000)
	s.UpsertActive("paused", nil, 1000)
	s.Pause("paused", 1100)
	s.UpdateSessionName("running", "existing")
	s.UpdateSessionModel("running", "model")
	bridge := &fakeBridge{connected: true, get: func(string) (*protocol.OCSession, error) {
		return nil, context.DeadlineExceeded
	}}
	p := New(s, bridge, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, PauseGraceMin: 1000000000, InactivityErrorSec: 300}, nil, &fakeEnqueuer{}, nil)

	// When
	p.pollOnce(context.Background())

	// Then
	if len(bridge.calls) != 2 {
		t.Fatalf("polled %v, want running and paused", bridge.calls)
	}
	n, _ := s.Find("running")
	if n.LastQueryStatus != sheet.StatusOK || n.SessionName != "existing" || n.Model != "model" {
		t.Fatalf("transient error mutated node: %+v", n)
	}
}

func TestPollOnceRecoversErrorSickAndDeletedOnlyAfterSuccessfulPoll(t *testing.T) {
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return 1000 })
	for _, id := range []string{"error", "sick", "deleted", "paused"} {
		s.UpsertActive(id, nil, 1000)
	}
	s.MarkInactivityError("error")
	s.MarkSick("sick", 1100)
	s.MarkDeleted("deleted")
	s.Pause("paused", 1100)
	bridge := &fakeBridge{connected: true, get: func(id string) (*protocol.OCSession, error) {
		if id == "deleted" {
			return nil, nil
		}
		return &protocol.OCSession{ID: id}, nil
	}}
	p := New(s, bridge, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, PauseGraceMin: 5, InactivityErrorSec: 300}, nil, &fakeEnqueuer{}, nil)

	p.pollOnce(context.Background())
	for _, id := range []string{"error", "sick"} {
		n, _ := s.Find(id)
		if n.State != sheet.StateRunning {
			t.Fatalf("%s state=%q, want running", id, n.State)
		}
	}
	if n, ok := s.Find("deleted"); !ok || n.State != sheet.StateDeleted {
		t.Fatalf("deleted found=%v, want deleted after not_found", ok)
	}
}

func TestPollOnceArchivedIsOrdinarySuccessAndNotFoundDeletes(t *testing.T) {
	// Given
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return 1000 })
	s.UpsertActive("archived", nil, 1000)
	s.UpsertActive("gone", nil, 1000)
	bridge := &fakeBridge{connected: true, get: func(id string) (*protocol.OCSession, error) {
		if id == "gone" {
			return nil, nil
		}
		archived := int64(1)
		return &protocol.OCSession{ID: id, Archived: &archived, Title: "updated", Model: "new-model"}, nil
	}}
	p := New(s, bridge, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, PauseGraceMin: 5, InactivityErrorSec: 300}, nil, &fakeEnqueuer{}, nil)

	// When
	p.pollOnce(context.Background())

	// Then
	archived, _ := s.Find("archived")
	if archived.State != sheet.StateRunning || archived.SessionName != "updated" || archived.Model != "new-model" {
		t.Fatalf("archived response = %+v, want ordinary successful update", archived)
	}
	deleted, _ := s.Find("gone")
	if deleted.State != sheet.StateDeleted {
		t.Fatalf("not-found state = %q, want deleted", deleted.State)
	}
}

func TestWalkAndEnqueueMarksGlobalDefaultExpirationAsError(t *testing.T) {
	// Given
	s := sheet.New(60, nil)
	s.SetNowFn(func() int64 { return 2000 })
	s.UpsertActive("a", nil, 1000)
	s.SetLastActivityAt("a", 1600)
	n, _ := s.Find("a")
	p := New(s, &fakeBridge{connected: true}, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, PauseGraceMin: 5, InactivityErrorSec: 300}, nil, &fakeEnqueuer{}, nil)

	// When
	p.WalkAndEnqueue(n)

	// Then
	live, _ := s.Find("a")
	if live.State != sheet.StateError {
		t.Fatalf("state = %q, want error", live.State)
	}
}
