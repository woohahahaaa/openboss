package poller

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
	"github.com/woohahahaaa/wogo/center/internal/reminder"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// fakeEye is the minimum EyeAPI the poller needs: a configurable
// "connected" flag and a hookable session getter.
type fakeEye struct {
	connected bool
	sessions  []protocol.OCSession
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

// fakeEnqueuer records every node handed to it by the poller.
type fakeEnqueuer struct {
	ids []string
}

func (e *fakeEnqueuer) Enqueue(n *sheet.Node) { e.ids = append(e.ids, n.SessionID) }
func (e *fakeEnqueuer) Notify()               {}

// TestPollOnceFrozenParentClockStopped asserts that a parent whose clock is
// frozen is left alone by the poller: its lastActivityAgo is not incremented
// and it is never handed to the reminder queue, even when its idle age has
// already crossed the quiet threshold.
func TestPollOnceFrozenParentClockStopped(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil) // 5 min default quiet → 300 s
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("parent", nil, fixedNow)
	if n, _ := s.Find("parent"); n != nil {
		n.QuietSeconds = 300
	}
	s.UpsertActive("child", []string{"parent"}, fixedNow+10)
	if n, _ := s.Find("child"); n != nil {
		n.QuietSeconds = 300
	}
	s.RecomputeFrozen()
	parent, _ := s.Find("parent")
	if !parent.Frozen {
		t.Fatal("precondition: parent should be frozen")
	}
	if parent.State != sheet.StateSubsessionWorking {
		t.Fatalf("parent state = %q, want %q", parent.State, sheet.StateSubsessionWorking)
	}
	// Anchor the activity clock at fixedNow-300 so the parent starts at
	// the quiet threshold; the poller derives the idle age from it.
	s.SetLastActivityAt("parent", fixedNow-300)

	enq := &fakeEnqueuer{}
	p := &Poller{
		sheet:     s,
		eye:       &fakeEye{connected: true},
		enqueuer:  enq,
		overrides: nil,
		nowSec:    func() int64 { return fixedNow },
		cfg:       PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5},
		logf:      func(string, ...interface{}) {},
	}
	p.pollOnce(context.Background())

	if got := parent.LastValidAt; got != fixedNow-300 {
		t.Fatalf("frozen parent clock moved: LastValidAt=%d, want %d", got, fixedNow-300)
	}
	if got := len(enq.ids); got != 0 {
		t.Fatalf("frozen parent must not be enqueued; got %v", enq.ids)
	}
}

// TestPollOnceCanvasTakeoverDoesNotPromoteParentState asserts that with a
// canvas evaluator installed the poller only recomputes Frozen: the parent's
// State stays exactly as the canvas wrote it, so the built-in promotion cannot
// fight the drawn flow (and leave StateColor stale).
func TestPollOnceCanvasTakeoverDoesNotPromoteParentState(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("parent", nil, fixedNow)
	s.UpsertActive("child", []string{"parent"}, fixedNow+10)

	enq := &fakeEnqueuer{}
	p := &Poller{
		sheet:     s,
		eye:       &fakeEye{connected: true},
		enqueuer:  enq,
		overrides: nil,
		nowSec:    func() int64 { return fixedNow },
		cfg:       PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5},
		logf:      func(string, ...interface{}) {},
	}
	p.SetCanvasEvaluator(func(string) error { return nil })

	p.pollOnce(context.Background())

	parent, _ := s.Find("parent")
	if parent.State != sheet.StateWorking {
		t.Fatalf("canvas takeover must leave parent state to the canvas, got %q", parent.State)
	}
	if !parent.Frozen {
		t.Fatal("canvas takeover must still recompute Frozen for the parent")
	}
}

// TestPollOnceLegacyPromotesParentState pins the no-canvas branch: without an
// evaluator the built-in reconciliation still promotes a parent with a live
// direct child to subsession_working.
func TestPollOnceLegacyPromotesParentState(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("parent", nil, fixedNow)
	s.UpsertActive("child", []string{"parent"}, fixedNow+10)

	enq := &fakeEnqueuer{}
	p := &Poller{
		sheet:     s,
		eye:       &fakeEye{connected: true},
		enqueuer:  enq,
		overrides: nil,
		nowSec:    func() int64 { return fixedNow },
		cfg:       PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5},
		logf:      func(string, ...interface{}) {},
	}

	p.pollOnce(context.Background())

	parent, _ := s.Find("parent")
	if parent.State != sheet.StateSubsessionWorking {
		t.Fatalf("legacy poller parent state = %q, want %q", parent.State, sheet.StateSubsessionWorking)
	}
	if !parent.Frozen {
		t.Fatal("legacy poller must mark the parent with a live child Frozen")
	}
}

func TestPollerRecordsSubsessionLifecycle_when_working_children_finish(t *testing.T) {
	// Given
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return 1000 })
	s.SetNowFn(func() int64 { return 1000 })
	s.SetNowFn(func() int64 { return 1_000_000 })
	s.UpsertActive("parent", nil, 1_000_000)
	if n, _ := s.Find("parent"); n != nil {
		n.QuietSeconds = 300
	}
	s.UpsertActive("child", []string{"parent"}, 1_000_000)
	if n, _ := s.Find("child"); n != nil {
		n.QuietSeconds = 300
	}
	activity := activitylog.New()
	p := New(s, &fakeEye{connected: true, get: func(id string) (*protocol.OCSession, error) {
		return &protocol.OCSession{ID: id}, nil
	}}, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5}, nil, &fakeEnqueuer{}, nil)
	p.SetActivityRecorder(activity)

	// When
	p.pollOnce(context.Background())
	s.Stop("child", 1_000_001)
	p.pollOnce(context.Background())

	// Then
	var lifecycle []activitylog.Entry
	for _, entry := range activity.Entries("parent") {
		if entry.Action == activitylog.ActionSubsessionWorking || entry.Action == activitylog.ActionSubsessionFinished {
			lifecycle = append(lifecycle, entry)
		}
	}
	if len(lifecycle) != 2 || lifecycle[0].Action != activitylog.ActionSubsessionWorking || lifecycle[0].Snapshot.State != sheet.StateSubsessionWorking || lifecycle[1].Action != activitylog.ActionSubsessionFinished || lifecycle[1].Snapshot.State != sheet.StateWorking {
		t.Fatalf("parent lifecycle = %#v; want working then finished lifecycle", lifecycle)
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
	if n, _ := s.Find("parent"); n != nil {
		n.QuietSeconds = 300
	}
	s.RecomputeFrozen()
	s.SetLastActivityAt("parent", fixedNow-300)

	enq := &fakeEnqueuer{}
	p := &Poller{
		sheet:     s,
		eye:       &fakeEye{connected: true},
		enqueuer:  enq,
		overrides: nil,
		nowSec:    func() int64 { return fixedNow },
		cfg:       PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5},
		logf:      func(string, ...interface{}) {},
	}
	// Walk the snapshot clone the test holds; WalkAndEnqueue mutates the
	// clone in place, so the assertion reads back from the same tree.
	snap := s.Snapshot()
	for _, root := range snap {
		p.WalkAndEnqueue(root)
	}

	if got := snap[0].LastValidAt; got != fixedNow-300 {
		t.Fatalf("unfrozen parent clock = %d, want %d", got, fixedNow-300)
	}
	if len(enq.ids) != 1 || enq.ids[0] != "parent" {
		t.Fatalf("expected parent enqueued, got %v", enq.ids)
	}
}

func TestWalkAndEnqueueRemindsParentWhenChildrenAreStopped(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("parent", nil, fixedNow)
	if n, _ := s.Find("parent"); n != nil {
		n.QuietSeconds = 300
	}
	s.UpsertActive("child", []string{"parent"}, fixedNow)
	if n, _ := s.Find("child"); n != nil {
		n.QuietSeconds = 300
	}
	s.Stop("child", fixedNow)
	s.RecomputeFrozen()
	s.SetLastActivityAt("parent", fixedNow-300)

	enq := &fakeEnqueuer{}
	p := &Poller{
		sheet:     s,
		enqueuer:  enq,
		overrides: nil,
		nowSec:    func() int64 { return fixedNow },
		cfg:       PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5},
		logf:      func(string, ...interface{}) {},
	}

	snap := s.Snapshot()
	p.WalkAndEnqueue(snap[0])

	if len(enq.ids) != 1 || enq.ids[0] != "parent" {
		t.Fatalf("expected stopped-child parent enqueued, got %v", enq.ids)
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
	if n, _ := s.Find("parent"); n != nil {
		n.QuietSeconds = 300
	}
	s.UpsertActive("child", []string{"parent"}, fixedNow+10)
	if n, _ := s.Find("child"); n != nil {
		n.QuietSeconds = 300
	}
	s.RecomputeFrozen()
	s.SetLastActivityAt("child", fixedNow-300)

	enq := &fakeEnqueuer{}
	p := &Poller{
		sheet:     s,
		eye:       &fakeEye{connected: true},
		enqueuer:  enq,
		overrides: nil,
		nowSec:    func() int64 { return fixedNow },
		cfg:       PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5},
		logf:      func(string, ...interface{}) {},
	}
	// Snapshot is cloned (cloneNode); walkAndEnqueue mutates the clone in
	// place, not the live sheet — read back from the snapshot we walked.
	snap := s.Snapshot()
	for _, root := range snap {
		p.WalkAndEnqueue(root)
	}
	var childSnap *sheet.Node
	for _, n := range snap {
		if n.SessionID == "child" {
			childSnap = n
			break
		}
	}
	if childSnap == nil {
		t.Fatal("flat snapshot missing child row")
	}
	if got := childSnap.LastValidAt; got != fixedNow-300 {
		t.Fatalf("child clock = %d, want %d (subtree unaffected)", got, fixedNow-300)
	}
	if len(enq.ids) != 1 || enq.ids[0] != "child" {
		t.Fatalf("expected child enqueued, got %v", enq.ids)
	}
}

func TestWalkAndEnqueueSkipsSickNode(t *testing.T) {
	s := sheet.New(5, nil)
	s.UpsertActive("sick", nil, 1000)
	if n, _ := s.Find("sick"); n != nil {
		n.QuietSeconds = 300
	}
	s.MarkSick("sick", 2000)
	n, _ := s.Find("sick")
	anchor := time.Now().Unix() - 300
	n.LastValidAt = anchor

	enq := &fakeEnqueuer{}
	p := &Poller{
		sheet:    s,
		enqueuer: enq,
		cfg:      PollerCfg{PollIntervalSec: 30, ReminderLimit: 5, StopGraceMin: 5},
		logf:     func(string, ...interface{}) {},
	}
	p.WalkAndEnqueue(n)

	if n.LastValidAt != anchor {
		t.Fatalf("sick node clock moved: %d, want %d", n.LastValidAt, anchor)
	}
	if len(enq.ids) != 0 {
		t.Fatalf("sick node must not be enqueued, got %v", enq.ids)
	}
}

func TestWalkAndEnqueueSkipsRecentlyRemindedNode(t *testing.T) {
	s := sheet.New(5, nil)
	s.UpsertActive("warm", nil, 1000)
	if n, _ := s.Find("warm"); n != nil {
		n.QuietSeconds = 300
	}
	n, _ := s.Find("warm")
	n.LastValidAt = time.Now().Unix() - 300
	n.ReminderedCount = 1
	s.SetLastRemindedAt("warm", time.Now().Unix())

	enq := &fakeEnqueuer{}
	p := &Poller{
		sheet:    s,
		enqueuer: enq,
		cfg:      PollerCfg{PollIntervalSec: 30, ReminderLimit: 5, StopGraceMin: 5},
		logf:     func(string, ...interface{}) {},
	}
	p.WalkAndEnqueue(n)

	if len(enq.ids) != 0 {
		t.Fatalf("recently reminded node must not be enqueued before cooldown, got %v", enq.ids)
	}
}

func TestWalkAndEnqueueReenqueuesAfterCooldownElapses(t *testing.T) {
	s := sheet.New(5, nil)
	s.UpsertActive("cooled", nil, 1000)
	if n, _ := s.Find("cooled"); n != nil {
		n.QuietSeconds = 300
	}
	n, _ := s.Find("cooled")
	n.LastValidAt = time.Now().Unix() - 300
	n.QuietSeconds = 300
	n.ReminderedCount = 1
	s.SetLastRemindedAt("cooled", time.Now().Unix()-300)

	enq := &fakeEnqueuer{}
	p := &Poller{
		sheet:    s,
		enqueuer: enq,
		cfg:      PollerCfg{PollIntervalSec: 30, ReminderLimit: 5, StopGraceMin: 5},
		logf:     func(string, ...interface{}) {},
	}
	p.WalkAndEnqueue(n)

	if len(enq.ids) != 1 || enq.ids[0] != "cooled" {
		t.Fatalf("cooldown-elapsed node must be enqueued once, got %v", enq.ids)
	}
}

func TestPollOnceTimeoutMarksWorkingErrorButPreservesData(t *testing.T) {
	// Given
	s := sheet.New(5, nil)
	s.UpsertActive("working", nil, 1000)
	if n, _ := s.Find("working"); n != nil {
		n.QuietSeconds = 300
	}
	s.UpsertActive("stopped", nil, 1000)
	if n, _ := s.Find("stopped"); n != nil {
		n.QuietSeconds = 300
	}
	s.Stop("stopped", 1100)
	s.UpdateSessionName("working", "existing")
	s.UpdateSessionModel("working", "model")
	eye := &fakeEye{connected: true, get: func(string) (*protocol.OCSession, error) {
		return nil, context.DeadlineExceeded
	}}
	p := New(s, eye, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 1000000000}, nil, &fakeEnqueuer{}, nil)

	// When
	p.pollOnce(context.Background())

	// Then
	if len(eye.calls) != 2 {
		t.Fatalf("polled %v, want working and stopped", eye.calls)
	}
	n, _ := s.Find("working")
	if n.State != sheet.StateError {
		t.Fatalf("timed-out working state = %q, want %q", n.State, sheet.StateError)
	}
	if n.SessionName != "existing" || n.Model != "model" {
		t.Fatalf("transient error mutated node data: %+v", n)
	}
	stopped, _ := s.Find("stopped")
	if stopped.State != sheet.StateStopped {
		t.Fatalf("timed-out stopped state = %q, want %q (stop must survive)", stopped.State, sheet.StateStopped)
	}
}

func TestPollOnceTimeoutMarksSessionError(t *testing.T) {
	// Given — a working session whose status query times out.
	s := sheet.New(5, nil)
	s.UpsertActive("slow", nil, 1000)
	if n, _ := s.Find("slow"); n != nil {
		n.QuietSeconds = 300
	}
	eye := &fakeEye{connected: true, get: func(string) (*protocol.OCSession, error) {
		return nil, context.DeadlineExceeded
	}}
	p := New(s, eye, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 1000000000}, nil, &fakeEnqueuer{}, nil)

	// When
	p.pollOnce(context.Background())

	// Then — the timed-out session is classified as error, not working.
	n, ok := s.Find("slow")
	if !ok {
		t.Fatal("session missing from sheet")
	}
	if n.State != sheet.StateError {
		t.Fatalf("timed-out state = %q, want %q", n.State, sheet.StateError)
	}
}

func TestPollOnceRecoversTimeoutErrorAfterSuccessfulPoll(t *testing.T) {
	// Given — a session marked error by a previous timeout.
	s := sheet.New(5, nil)
	s.UpsertActive("slow", nil, 1000)
	if n, _ := s.Find("slow"); n != nil {
		n.QuietSeconds = 300
	}
	s.MarkInactivityError("slow")
	eye := &fakeEye{connected: true, get: func(string) (*protocol.OCSession, error) {
		return &protocol.OCSession{ID: "slow"}, nil
	}}
	p := New(s, eye, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5}, nil, &fakeEnqueuer{}, nil)

	// When — the next poll succeeds.
	p.pollOnce(context.Background())

	// Then — the session recovers to working.
	n, _ := s.Find("slow")
	if n.State != sheet.StateWorking {
		t.Fatalf("recovered state = %q, want %q", n.State, sheet.StateWorking)
	}
}

func TestPollOnceRecoversErrorSickAndDeletedOnlyAfterSuccessfulPoll(t *testing.T) {
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return 1000 })
	for _, id := range []string{"error", "sick", "deleted", "stopped"} {
		s.UpsertActive(id, nil, 1000)
	}
	s.MarkInactivityError("error")
	s.MarkSick("sick", 1100)
	s.MarkDeleted("deleted")
	s.Stop("stopped", 1100)
	eye := &fakeEye{connected: true, get: func(id string) (*protocol.OCSession, error) {
		if id == "deleted" {
			return nil, nil
		}
		return &protocol.OCSession{ID: id}, nil
	}}
	p := New(s, eye, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 1000000000}, nil, &fakeEnqueuer{}, nil)

	p.pollOnce(context.Background())
	for _, id := range []string{"error", "sick"} {
		n, _ := s.Find(id)
		if n.State != sheet.StateWorking {
			t.Fatalf("%s state=%q, want working", id, n.State)
		}
	}
	if n, ok := s.Find("deleted"); !ok || n.State != sheet.StateDeleted {
		t.Fatalf("deleted found=%v, want deleted after not_found", ok)
	}
}

func TestPollOnceArchivedMarksArchivedAndRecovers(t *testing.T) {
	// Given
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return 1000 })
	s.UpsertActive("archived", nil, 1000)
	if n, _ := s.Find("archived"); n != nil {
		n.QuietSeconds = 300
	}
	s.UpsertActive("gone", nil, 1000)
	if n, _ := s.Find("gone"); n != nil {
		n.QuietSeconds = 300
	}
	s.UpdateSessionName("archived", "event-title")
	s.UpdateSessionModel("archived", "event-model")
	archivedFlag := int64(1)
	clock := int64(1000)
	eye := &fakeEye{connected: true, get: func(id string) (*protocol.OCSession, error) {
		if id == "gone" {
			return nil, nil
		}
		if id == "archived" {
			return &protocol.OCSession{ID: id, Archived: &archivedFlag, Title: "updated", Model: "new-model"}, nil
		}
		return &protocol.OCSession{ID: id}, nil
	}}
	p := New(s, eye, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 1000000000, NowSec: func() int64 { return clock }}, nil, &fakeEnqueuer{}, nil)

	// When — first poll: the archived session reports Archived.
	p.pollOnce(context.Background())

	// Then — it is marked archived; the poll is a fresh get.session_info fetch,
	// so its title/model are written to the sheet like the event path does.
	archived, _ := s.Find("archived")
	if archived.State != sheet.StateArchived || archived.SessionName != "updated" || archived.Model != "new-model" {
		t.Fatalf("archived response = %+v, want state archived with poll-reported name/model", archived)
	}
	deleted, _ := s.Find("gone")
	// The not_found session must NOT be deleted by a single poll: the
	// debounce requires 3 consecutive not_found polls spanning 3 seconds.
	if deleted.State == sheet.StateDeleted {
		t.Fatalf("single not_found marked deleted: %+v", deleted)
	}

	// When — two more not_found polls crossing the 3-second debounce window.
	clock = 1001
	p.pollOnce(context.Background())
	clock = 1003
	p.pollOnce(context.Background())
	deleted, _ = s.Find("gone")
	if deleted.State != sheet.StateDeleted {
		t.Fatalf("not-found state = %q, want deleted after 3 polls across 3s", deleted.State)
	}

	// When — archive is lifted (no Archived flag).
	eye.get = func(id string) (*protocol.OCSession, error) {
		if id == "gone" {
			return nil, nil
		}
		return &protocol.OCSession{ID: id}, nil
	}
	clock = 1010
	p.pollOnce(context.Background())

	// Then — the archived session recovers to working; the gone session does
	// not (it still reports not_found and its streak simply keeps counting).
	archived, _ = s.Find("archived")
	if archived.State != sheet.StateWorking {
		t.Fatalf("unarchived state = %q, want working", archived.State)
	}
}

func TestWalkAndEnqueueEvictsStaleErrorAndDeleted(t *testing.T) {
	// Given — error/deleted/archived/parent_archived sessions whose last valid
	// activity is 10 minutes ago, beyond the 5-minute grace window.
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return time.Now().Unix() - 600 })
	s.UpsertActive("error", nil, 0)
	if n, _ := s.Find("error"); n != nil {
		n.QuietSeconds = 300
	}
	s.MarkInactivityError("error")
	s.UpsertActive("deleted", nil, 0)
	if n, _ := s.Find("deleted"); n != nil {
		n.QuietSeconds = 300
	}
	s.MarkDeleted("deleted")
	s.UpsertActive("archived", nil, 0)
	if n, _ := s.Find("archived"); n != nil {
		n.QuietSeconds = 300
	}
	s.MarkArchived("archived")
	s.UpsertActive("parent_archived", nil, 0)
	if n, _ := s.Find("parent_archived"); n != nil {
		n.QuietSeconds = 300
		n.State = sheet.StateParentArchived
	}
	p := New(s, &fakeEye{connected: true}, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5}, nil, &fakeEnqueuer{}, nil)

	// When
	for _, root := range s.Snapshot() {
		p.WalkAndEnqueue(root)
	}

	// Then — all terminal states are evicted after the grace window instead
	// of lingering on the sheet forever.
	for _, id := range []string{"error", "deleted", "archived", "parent_archived"} {
		if _, ok := s.Find(id); ok {
			t.Fatalf("stale %s session still on sheet, want evicted", id)
		}
	}
}

func TestWalkAndEnqueueTimeoutEntersRemindingNotError(t *testing.T) {
	// Given — quiet threshold 300s, idle age 400s: the session is overdue.
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return 2000 })
	s.UpsertActive("a", nil, 1000)
	if n, _ := s.Find("a"); n != nil {
		n.QuietSeconds = 300
	}
	s.SetLastActivityAt("a", 1600)
	activity := activitylog.New()
	enq := &fakeEnqueuer{}
	p := New(s, &fakeEye{connected: true}, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5}, nil, enq, nil)
	p.SetActivityRecorder(activity)
	n, _ := s.Find("a")

	// When
	p.WalkAndEnqueue(n)

	// Then — the node is handed to the reminder queue and the state stays
	// working: timeout starts reminding, it must never produce error.
	live, _ := s.Find("a")
	if live.State != sheet.StateWorking {
		t.Fatalf("state = %q, want working (timeout must not error)", live.State)
	}
	if len(enq.ids) != 1 || enq.ids[0] != "a" {
		t.Fatalf("enqueued %v, want [a]", enq.ids)
	}
	// The timeout activity record is written by the reminder queue on first
	// dispatch, not by the poller.
	if got := activity.Entries("a"); len(got) != 0 {
		t.Fatalf("poller activity = %#v, want none", got)
	}
}

// recordingSender is a real reminder.Queue sender stub that captures every
// dispatched remind on a buffered channel, mirroring reminder_test's fakeSender.
type recordingSender struct {
	reminds chan string
}

func (s *recordingSender) SendRemind(_ context.Context, sessionID, _ string, _ int64) error {
	s.reminds <- sessionID
	return nil
}

func newRecordingSender() *recordingSender {
	return &recordingSender{
		reminds: make(chan string, 16),
	}
}

// TestEvaluateSessionEnqueuesQuietSessionImmediately asserts that
// EvaluateSession wakes the reminder queue for a session that is already quiet
// at the moment Center mutates it — without any poll cycle and without a
// connected eye. The quiet checkpoint is the same one WalkAndEnqueue uses.
func TestEvaluateSessionEnqueuesQuietSessionImmediately(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil) // 5 min default quiet -> 300 s
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("quiet", nil, fixedNow)
	if n, _ := s.Find("quiet"); n != nil {
		n.QuietSeconds = 300
	}
	s.SetLastActivityAt("quiet", fixedNow-400) // idle 400s >= 300s quiet

	sender := newRecordingSender()
	q := reminder.New(sender, s, 10, nil)
	p := &Poller{
		sheet:     s,
		enqueuer:  q,
		overrides: nil,
		cfg:       PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5},
		logf:      func(string, ...interface{}) {},
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go q.Run(ctx)

	// When: Center mutates a session fact and immediately evaluates it.
	p.EvaluateSession("quiet")

	select {
	case id := <-sender.reminds:
		if id != "quiet" {
			t.Fatalf("dispatched session = %q, want quiet", id)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("quiet session reminder was not dispatched immediately")
	}
	select {
	case extra := <-sender.reminds:
		t.Fatalf("unexpected extra reminder: %q", extra)
	case <-time.After(200 * time.Millisecond):
	}
}

// TestEvaluateSessionGateWhenMonitoringOff asserts the global monitoring
// switch gates the event-driven evaluation path: a quiet session is NOT
// enqueued while MonitorEnabled reports false, even though everything else
// (sheet state, queue) would have qualified it.
func TestEvaluateSessionGateWhenMonitoringOff(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil) // 5 min default quiet -> 300 s
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("quiet", nil, fixedNow)
	if n, _ := s.Find("quiet"); n != nil {
		n.QuietSeconds = 300
	}
	s.SetLastActivityAt("quiet", fixedNow-400) // idle 400s >= 300s quiet

	sender := newRecordingSender()
	q := reminder.New(sender, s, 10, nil)
	enq := &fakeEnqueuer{}
	p := &Poller{
		sheet:    s,
		enqueuer: enq,
		cfg: PollerCfg{
			PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5,
			MonitorEnabled: func() bool { return false },
		},
		logf: func(string, ...interface{}) {},
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go q.Run(ctx)

	p.EvaluateSession("quiet")

	select {
	case id := <-sender.reminds:
		t.Fatalf("monitoring off must not dispatch reminders, got %q", id)
	case <-time.After(200 * time.Millisecond):
	}
	if len(enq.ids) != 0 {
		t.Fatalf("monitoring off must not enqueue; got %v", enq.ids)
	}
}

// TestEvaluateSessionDoesNotDuplicateEnqueue asserts two back-to-back
// evaluations of the same quiet session produce a single dispatch, not two:
// the queue's pending set deduplicates across the periodic walk and the
// immediate callback path.
func TestEvaluateSessionDoesNotDuplicateEnqueue(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil)
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("quiet", nil, fixedNow)
	if n, _ := s.Find("quiet"); n != nil {
		n.QuietSeconds = 300
	}
	s.SetLastActivityAt("quiet", fixedNow-400)

	sender := newRecordingSender()
	q := reminder.New(sender, s, 10, nil)
	p := &Poller{
		sheet:     s,
		enqueuer:  q,
		overrides: nil,
		cfg:       PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5},
		logf:      func(string, ...interface{}) {},
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go q.Run(ctx)

	// When: the same quiet session is evaluated twice before dispatch.
	p.EvaluateSession("quiet")
	p.EvaluateSession("quiet")

	select {
	case <-sender.reminds:
	case <-time.After(2 * time.Second):
		t.Fatal("no reminder dispatched after double evaluation")
	}
	select {
	case extra := <-sender.reminds:
		t.Fatalf("duplicate reminder dispatched: %q", extra)
	case <-time.After(200 * time.Millisecond):
	}
}

// TestEvaluateSessionSkipsFrozenSession asserts EvaluateSession applies the
// frozen-parent exemption: a parent waiting on a working child is not reminded
// even when the callback path evaluates it immediately.
func TestEvaluateSessionSkipsFrozenSession(t *testing.T) {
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
	s.RecomputeFrozen()
	s.SetLastActivityAt("parent", fixedNow-400)

	sender := newRecordingSender()
	q := reminder.New(sender, s, 10, nil)
	p := &Poller{
		sheet:     s,
		enqueuer:  q,
		overrides: nil,
		cfg:       PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5},
		logf:      func(string, ...interface{}) {},
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go q.Run(ctx)

	p.EvaluateSession("parent")

	select {
	case id := <-sender.reminds:
		t.Fatalf("frozen parent got reminded: %q", id)
	case <-time.After(200 * time.Millisecond):
	}
}

func TestWalkAndEnqueueClearsActivityOnlyWhenEvicting(t *testing.T) {
	t.Run("eviction clears activity", func(t *testing.T) {
		// Given
		s := sheet.New(5, nil)
		s.UpsertActive("evicted", nil, time.Now().Unix())
		if n, _ := s.Find("evicted"); n != nil {
			n.QuietSeconds = 300
		}
		s.Stop("evicted", time.Now().Add(-2*time.Minute).Unix())
		activity := activitylog.New()
		activity.Record(activitylog.Record{SessionID: "evicted", Action: activitylog.ActionUserInputText})
		p := New(s, &fakeEye{connected: true}, PollerCfg{StopGraceMin: 1}, nil, &fakeEnqueuer{}, nil)
		p.SetActivityRecorder(activity)
		n, _ := s.Find("evicted")

		// When
		p.WalkAndEnqueue(n)

		// Then
		if got := activity.Entries("evicted"); len(got) != 0 {
			t.Fatalf("evicted activity = %#v, want cleared", got)
		}
	})

	t.Run("retained deleted state preserves activity", func(t *testing.T) {
		// Given
		s := sheet.New(5, nil)
		s.UpsertActive("deleted", nil, time.Now().Unix())
		if n, _ := s.Find("deleted"); n != nil {
			n.QuietSeconds = 300
		}
		s.MarkDeleted("deleted")
		activity := activitylog.New()
		activity.Record(activitylog.Record{SessionID: "deleted", Action: activitylog.ActionUserInputText})
		p := New(s, &fakeEye{connected: true}, PollerCfg{StopGraceMin: 1}, nil, &fakeEnqueuer{}, nil)
		p.SetActivityRecorder(activity)
		n, _ := s.Find("deleted")

		// When
		p.WalkAndEnqueue(n)

		// Then
		if got := activity.Entries("deleted"); len(got) != 1 {
			t.Fatalf("retained deleted activity = %#v, want preserved entry", got)
		}
	})
}

func TestDeadlineFiresWhenQuietThresholdReached(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(5, nil) // 5 min quiet -> 300s
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("quiet", nil, fixedNow)
	if n, _ := s.Find("quiet"); n != nil {
		n.QuietSeconds = 300
	}
	s.SetLastActivityAt("quiet", fixedNow-400) // idle 400s >= 300s quiet

	enq := &fakeEnqueuer{}
	p := &Poller{
		sheet:      s,
		enqueuer:   enq,
		cfg:        PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5},
		logf:       func(string, ...interface{}) {},
		deadlineCh: make(chan struct{}, 1),
	}

	// When: the deadline is already past, so firing evaluates immediately.
	p.fireDeadlines(context.Background())

	if len(enq.ids) != 1 || enq.ids[0] != "quiet" {
		t.Fatalf("deadline-fired session %v, want [quiet]", enq.ids)
	}
}

func TestDeadlineSkipsFrozenAndNonWorkingNodes(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(300, nil)
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("parent", nil, fixedNow)
	if n, _ := s.Find("parent"); n != nil {
		n.QuietSeconds = 300
	}
	s.UpsertActive("child", []string{"parent"}, fixedNow)
	if n, _ := s.Find("child"); n != nil {
		n.QuietSeconds = 300
	}
	s.SetLastActivityAt("child", fixedNow-400)
	s.RecomputeFrozen()
	s.Stop("child2", 1000)
	s.UpsertActive("child2", nil, fixedNow-400)

	enq := &fakeEnqueuer{}
	p := &Poller{
		sheet:      s,
		enqueuer:   enq,
		cfg:        PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5},
		logf:       func(string, ...interface{}) {},
		deadlineCh: make(chan struct{}, 1),
	}

	p.fireDeadlines(context.Background())

	for _, id := range enq.ids {
		if id == "parent" || id == "child2" {
			t.Fatalf("frozen/stopped node %q must not be deadline-fired, got %v", id, enq.ids)
		}
	}
}

// TestPollOnceArmsQuietDeadlineTimer guards the fix for reminders arriving
// only on the next 30s poll tick: pollOnce must re-arm the quiet-deadline
// timer from the freshest sheet state, so a session that turns quiet between
// cycles is reminded on time instead of 0-30s late.
func TestPollOnceArmsQuietDeadlineTimer(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(300, nil)
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("quiet", nil, fixedNow)
	if n, _ := s.Find("quiet"); n != nil {
		n.QuietSeconds = 300
	}
	s.SetLastActivityAt("quiet", fixedNow-400) // idle 400s >= 300s quiet

	enq := &fakeEnqueuer{}
	p := New(s, &fakeEye{connected: true}, PollerCfg{PollIntervalSec: 30, ReminderLimit: 10, StopGraceMin: 5}, nil, enq, nil)

	p.pollOnce(context.Background())

	p.dlMu.Lock()
	timer := p.dlTimer
	p.dlMu.Unlock()
	if timer == nil {
		t.Fatal("pollOnce must arm the quiet-deadline timer, got nil")
	}
	// The deadline is already past (LastValidAt + 300s = fixedNow+? ...), so
	// the timer must be armed to fire immediately and evaluate the session.
	if !timer.Stop() {
		select {
		case <-p.deadlineCh:
		default:
			t.Fatal("deadline timer fired but deadlineCh has no wake-up")
		}
	}
}

// TestRefreshDeadlineDoesNotBusyLoop guards the busy-loop fix: an overdue
// session that is still between enqueue and dispatch (LastRemindedAt == 0)
// used to make refreshDeadline arm a zero-delay timer, so fireDeadlines
// re-fired immediately, re-evaluated the same session, and spun at thousands
// of iterations per second (each one writing an enqueue decision log). The
// re-arm must use a bounded delay instead, leaving actual re-sends to the
// queue's retry gate.
func TestRefreshDeadlineDoesNotBusyLoop(t *testing.T) {
	const fixedNow int64 = 1_000_000
	s := sheet.New(300, nil) // quiet 300s
	s.SetNowFn(func() int64 { return fixedNow })
	s.UpsertActive("quiet", nil, fixedNow)
	if n, _ := s.Find("quiet"); n != nil {
		n.QuietSeconds = 300
	}
	s.SetLastActivityAt("quiet", fixedNow-400) // idle 400s >= 300s, LastRemindedAt == 0

	p := &Poller{
		sheet:      s,
		enqueuer:   &fakeEnqueuer{},
		cfg:        PollerCfg{PollIntervalSec: 30, ReminderLimit: 5, StopGraceMin: 5},
		logf:       func(string, ...interface{}) {},
		deadlineCh: make(chan struct{}, 1),
	}

	// When: the quiet deadline has already passed and no reminder has gone out.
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
