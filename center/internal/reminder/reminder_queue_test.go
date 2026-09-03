package reminder

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

func TestProcessFailedSendPreservesCountAndRetriesAfterCooldown(t *testing.T) {
	// Given
	sh := sheet.New(1, nil)
	sh.UpsertActive("a", nil, 1000)
	sender := &fakeSender{
		reminds:   make(chan string, 4),
		aborts:    make(chan string, 1),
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
	id, ok := q.dequeue(context.Background())
	if !ok || id != "a" {
		t.Fatalf("dequeued session = %q, want a", id)
	}
	q.process(context.Background(), id)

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
	id, ok = q.dequeue(context.Background())
	if !ok || id != "a" {
		t.Fatalf("retry dequeued session = %q, want a", id)
	}
	q.process(context.Background(), id)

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
	sh.UpsertActive("a", nil, 1000)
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

func TestProcessSuccessfulSendIncrementsOnceBeforeLimitAbort(t *testing.T) {
	// Given
	sh := sheet.New(1, nil)
	sh.UpsertActive("a", nil, 1000)
	q, sender := newTestQueue(sh, 1)
	n, ok := sh.Find("a")
	if !ok {
		t.Fatal("node missing")
	}

	// When
	q.Enqueue(n)
	id, ok := q.dequeue(context.Background())
	if !ok || id != "a" {
		t.Fatalf("dequeued session = %q, want a", id)
	}
	q.process(context.Background(), id)

	// Then
	select {
	case got := <-sender.reminds:
		if !strings.Contains(got, "[openboss]") {
			t.Fatalf("reminder payload = %q, want template text", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("reminder never sent")
	}
	select {
	case id := <-sender.aborts:
		if id != "a" {
			t.Fatalf("aborted %q, want a", id)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("abort never sent at limit")
	}
	if n, ok := sh.Find("a"); !ok || n.SickAt == 0 {
		t.Fatal("session should remain on sheet as sick after acknowledged limit delivery")
	}
}

func TestProcessAbortFailureRecordsEyeReasonInActivity(t *testing.T) {
	// Given — the eye answers the abort with a capability.unsupported error
	// (chatgpt: no control-plane API). SendAbort surfaces that reply as the
	// error, and the activity record must carry the eye's real reason so it
	// shows up in the session's operation records.
	sh := sheet.New(1, nil)
	sh.UpsertActive("a", nil, 1000)
	sender := &fakeSender{
		reminds: make(chan string, 4),
		aborts:  make(chan string, 1),
		abortErr: errors.New(
			"capability.unsupported: chatgpt: no control-plane API to abort or stop a Codex session",
		),
	}
	q := New(sender, sh, 1, nil)
	activity := activitylog.New()
	q.SetActivityRecorder(activity)
	n, ok := sh.Find("a")
	if !ok {
		t.Fatal("node missing")
	}

	// When
	q.Enqueue(n)
	id, ok := q.dequeue(context.Background())
	if !ok || id != "a" {
		t.Fatalf("dequeued session = %q, want a", id)
	}
	q.process(context.Background(), id)

	// Then
	entries := activity.Entries("a")
	if len(entries) == 0 {
		t.Fatal("no activity recorded")
	}
	last := entries[len(entries)-1]
	if last.Action != activitylog.ActionSendAbort {
		t.Fatalf("last entry action = %q, want send_abort", last.Action)
	}
	if last.Result != activitylog.ResultFailure {
		t.Fatalf("abort result = %q, want failure for an unsupported host", last.Result)
	}
	if !strings.Contains(last.Detail, "no control-plane API") {
		t.Fatalf("abort detail = %q, want the eye's unsupported reason", last.Detail)
	}
	select {
	case <-sender.aborts:
	default:
		t.Fatal("abort never sent")
	}
}
