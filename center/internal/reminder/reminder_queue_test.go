package reminder

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
	"github.com/woohahahaaa/wogo/center/internal/topologystore"
)

// newCanvasDispatcher wires the queue's state dispatch onto the factory canvas
// flow, so the terminal transitions (reminder_sick / remind_failed) are written
// by the canvas branches exactly like production — the Go state writers were
// deleted and the queue only decides when a transition happens.
func newCanvasDispatcher(t *testing.T, sh *sheet.Sheet) func(sessionID, eventType string) {
	t.Helper()
	eng, err := base.NewEngine(topologystore.BuiltinDefaultFlow(), nodelogic.NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine(builtin): %v", err)
	}
	base.SetRuntime(&base.Runtime{
		Sheet:         sh,
		SendReminder:  func(sid, text string) bool { return true },
		RemindText:    func(source, sid string) string { return source + "@" + sid },
		RemoveSession: func(sid string) { sh.Remove(sid) },
	})
	t.Cleanup(func() { base.SetRuntime(nil) })
	return func(sessionID, eventType string) {
		if err := eng.Run(map[string]any{"sessionID": sessionID, "eventType": eventType}); err != nil {
			t.Errorf("canvas %s: %v", eventType, err)
		}
	}
}

func TestProcessFailedSendPreservesCountAndRetriesAfterCooldown(t *testing.T) {
	// Given
	sh := sheet.New(1, nil)
	seedActive(sh, "a", nil, 1000)
	sender := &fakeSender{
		reminds:   make(chan string, 4),
		remindErr: errors.New("send failed"),
	}
	q := New(sender, sh, 3, nil)
	now := time.Unix(1000, 0)
	q.now = func() time.Time { return now }
	n, ok := sh.Find("a")
	if !ok {
		t.Fatal("node missing")
	}

	// When
	q.Enqueue(n)
	it, ok := q.dequeue(context.Background())
	if !ok || it.sessionID != "a" {
		t.Fatalf("dequeued session = %q, want a", it.sessionID)
	}
	q.process(context.Background(), it)

	// Then
	n, ok = sh.Find("a")
	if !ok {
		t.Fatal("failed delivery removed session")
	}
	if n.ReminderedCount != 0 {
		t.Fatalf("ReminderedCount = %d, want 0 after failed delivery", n.ReminderedCount)
	}
	q.Enqueue(n)
	if len(q.items) != 0 {
		t.Fatalf("cooldown enqueue queued %d items, want 0", len(q.items))
	}

	// When
	now = now.Add(reminderRetryDelay)
	sender.remindErr = nil
	q.Enqueue(n)
	it, ok = q.dequeue(context.Background())
	if !ok || it.sessionID != "a" {
		t.Fatalf("retry dequeued session = %q, want a", it.sessionID)
	}
	q.process(context.Background(), it)

	// Then
	n, ok = sh.Find("a")
	if !ok {
		t.Fatal("successful retry removed session before limit")
	}
	if n.ReminderedCount != 1 {
		t.Fatalf("ReminderedCount = %d after successful retry, want 1", n.ReminderedCount)
	}
}

func TestProcessRecordsTimeoutActivityOnFirstDispatchOnly(t *testing.T) {
	// Given
	sh := sheet.New(1, nil)
	seedActive(sh, "a", nil, 1000)
	sh.SetLastActivityAt("a", 400)
	q, sender := newTestQueue(sh, 3)
	activity := activitylog.New()
	q.SetActivityRecorder(activity)
	n, ok := sh.Find("a")
	if !ok {
		t.Fatal("node missing")
	}

	// When — first dispatch of the episode.
	q.Enqueue(n)
	id, _ := q.dequeue(context.Background())
	q.process(context.Background(), id)

	// Then — timeout record precedes the reminding record, exactly once.
	entries := activity.Entries("a")
	if len(entries) != 2 {
		t.Fatalf("activity entries = %#v, want timeout + reminding", entries)
	}
	if entries[0].Action != activitylog.ActionTimeoutNoActivity {
		t.Fatalf("first entry action = %q, want timeout_no_activity", entries[0].Action)
	}
	if entries[1].Action != activitylog.ActionSendReminding {
		t.Fatalf("second entry action = %q, want send_reminding", entries[1].Action)
	}
	select {
	case <-sender.reminds:
	default:
		t.Fatal("reminder never sent")
	}

	// When — second dispatch of the same episode (count already 1).
	n, _ = sh.Find("a")
	q.Enqueue(n)
	id, _ = q.dequeue(context.Background())
	q.process(context.Background(), id)

	// Then — no second timeout record.
	entries = activity.Entries("a")
	if len(entries) != 3 {
		t.Fatalf("activity entries after second dispatch = %#v, want 3 (no duplicate timeout)", entries)
	}
	if entries[2].Action != activitylog.ActionSendReminding {
		t.Fatalf("third entry action = %q, want send_reminding", entries[2].Action)
	}
}

func TestProcessAtLimitMarksSickWithoutAbort(t *testing.T) {
	// Given
	sh := sheet.New(1, nil)
	seedActive(sh, "a", nil, 1000)
	q, sender := newTestQueue(sh, 1)
	// The cap transition is a canvas event now: wire the real canvas so the
	// sick write lands exactly like production.
	q.SetStateDispatch(newCanvasDispatcher(t, sh))
	activity := activitylog.New()
	q.SetActivityRecorder(activity)
	n, ok := sh.Find("a")
	if !ok {
		t.Fatal("node missing")
	}

	// When — the single allowed reminder is delivered.
	q.Enqueue(n)
	it, ok := q.dequeue(context.Background())
	if !ok || it.sessionID != "a" {
		t.Fatalf("dequeued session = %q, want a", it.sessionID)
	}
	q.process(context.Background(), it)

	// Then — reminder delivered, max record written, no abort frame sent
	// (the Sender interface has no abort call at all anymore), node retained
	// as sick with the count at the limit.
	select {
	case got := <-sender.reminds:
		if !strings.Contains(got, "[openboss]") {
			t.Fatalf("reminder payload = %q, want template text", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("reminder never sent")
	}
	if n, ok := sh.Find("a"); !ok || n.EndAt == 0 || n.ReminderedCount != 1 {
		t.Fatal("session should stay on sheet as sick with count at the limit after cap")
	}
	entries := activity.Entries("a")
	if len(entries) == 0 {
		t.Fatal("no activity recorded")
	}
	last := entries[len(entries)-1]
	if last.Action != activitylog.ActionSendRemindingMax {
		t.Fatalf("last entry action = %q, want send_reminding_maximum", last.Action)
	}
}

// TestProcessStaleEnqueueDispatchesWithoutRecheck asserts the dispatch path
// carries no re-check: the canvas's 静默提醒 chain (its cap condition
// included) judged the enqueue, so a stale snapshot from the poller is
// dispatched as-is instead of being dropped against the sheet's current
// count.
func TestProcessStaleEnqueueDispatchesWithoutRecheck(t *testing.T) {
	sh := sheet.New(1, nil)
	seedActive(sh, "a", nil, 1000)
	q, sender := newTestQueue(sh, 2)
	q.SetStateDispatch(newCanvasDispatcher(t, sh))
	// Drive the node to the cap through the queue so Sheet state is
	// authoritative (count=limit, then the canvas reminder_sick branch writes
	// sick).
	for i := 0; i < 2; i++ {
		n, _ := sh.Find("a")
		q.Enqueue(n)
		it, _ := q.dequeue(context.Background())
		q.process(context.Background(), it)
		<-sender.reminds
	}
	// A stale enqueue from the poller (node snapshot taken before the cap)
	// still dispatches: no dispatch-time re-check remains.
	n, _ := sh.Find("a")
	q.Enqueue(n)
	it, _ := q.dequeue(context.Background())
	q.process(context.Background(), it)
	select {
	case <-sender.reminds:
	case <-time.After(2 * time.Second):
		t.Fatal("stale enqueue was dropped by a dispatch-time re-check")
	}
}

// TestProcessDispatchesAfterNodeRemoved asserts the dispatch path carries no
// re-check: the canvas judged the enqueue, so a row that left the sheet
// between enqueue and dispatch must not cancel the send — the counter write
// is simply a no-op.
func TestProcessDispatchesAfterNodeRemoved(t *testing.T) {
	sh := sheet.New(1, nil)
	seedActive(sh, "a", nil, 1000)
	q, sender := newTestQueue(sh, 3)
	n, ok := sh.Find("a")
	if !ok {
		t.Fatal("node missing")
	}
	q.Enqueue(n)
	it, ok := q.dequeue(context.Background())
	if !ok || it.sessionID != "a" {
		t.Fatalf("dequeued session = %q, want a", it.sessionID)
	}

	sh.Remove("a")
	q.process(context.Background(), it)

	select {
	case got := <-sender.reminds:
		if !strings.HasPrefix(got, "a|") {
			t.Fatalf("dispatch = %q, want session a", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("reminder skipped because the row left the sheet")
	}
}
