package reminder

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/sheet"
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
	now = now.Add(reminderRetryBaseDelay)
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
		metadata := parseReminderMetadata(t, got)
		if metadata.CurrentCount != 1 {
			t.Fatalf("reminder count in payload = %d, want 1", metadata.CurrentCount)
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
	if _, ok := sh.Find("a"); ok {
		t.Fatal("session still on sheet after acknowledged limit delivery")
	}
}
