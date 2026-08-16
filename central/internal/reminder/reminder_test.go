package reminder

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/sheet"
)

// fakeSender records remind/abort calls on buffered channels.
type fakeSender struct {
	reminds   chan string
	aborts    chan string
	remindErr error
	abortErr  error
}

func (f *fakeSender) SendRemind(_ context.Context, sessionID, text string) error {
	f.reminds <- sessionID + "|" + text
	return f.remindErr
}

func (f *fakeSender) SendAbort(_ context.Context, sessionID string) error {
	f.aborts <- sessionID
	return f.abortErr
}

func newTestQueue(sh *sheet.Sheet, limit int) (*Queue, *fakeSender) {
	sender := &fakeSender{
		reminds: make(chan string, 16),
		aborts:  make(chan string, 16),
	}
	return New(sender, sh, limit, nil), sender
}

func TestEnqueueDeduplicatesPendingSession(t *testing.T) {
	sh := sheet.New(1, nil)
	sh.UpsertActive("a", nil, 1000)
	n, ok := sh.Find("a")
	if !ok {
		t.Fatal("node missing")
	}
	q, sender := newTestQueue(sh, 3)

	q.Enqueue(n)
	q.Enqueue(n) // duplicate while pending must be ignored

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go q.Run(ctx)

	select {
	case <-sender.reminds:
	case <-time.After(2 * time.Second):
		t.Fatal("no reminder dispatched")
	}
	select {
	case extra := <-sender.reminds:
		t.Fatalf("duplicate reminder dispatched: %q", extra)
	case <-time.After(200 * time.Millisecond):
	}
}

func TestSequentialDispatchesGetUniqueCounts(t *testing.T) {
	sh := sheet.New(1, nil)
	sh.UpsertActive("a", nil, 1000)
	q, sender := newTestQueue(sh, 3)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go q.Run(ctx)

	for i, wantCount := range []int{1, 2} {
		n, ok := sh.Find("a")
		if !ok {
			t.Fatal("node missing")
		}
		q.Enqueue(n) // pending released after previous dispatch
		select {
		case got := <-sender.reminds:
			metadata := parseReminderMetadata(t, got)
			if metadata.CurrentCount != wantCount || metadata.Limit != 3 {
				t.Fatalf("dispatch %d metadata = %+v, want count %d and limit 3", i, metadata, wantCount)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("dispatch %d never arrived", i)
		}
	}
}

func TestProcessSkipsPausedSession(t *testing.T) {
	sh := sheet.New(1, nil)
	sh.UpsertActive("a", nil, 1000)
	sh.Pause("a", 2000)
	n, ok := sh.Find("a")
	if !ok {
		t.Fatal("node missing")
	}
	q, sender := newTestQueue(sh, 3)

	q.Enqueue(n)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go q.Run(ctx)

	select {
	case got := <-sender.reminds:
		t.Fatalf("paused session got a reminder: %q", got)
	case <-time.After(200 * time.Millisecond):
	}
}

func TestReminderLimitTriggersAbortAndRemoval(t *testing.T) {
	sh := sheet.New(1, nil)
	sh.UpsertActive("a", nil, 1000)
	q, sender := newTestQueue(sh, 2)

	for i := 0; i < 2; i++ {
		n, ok := sh.Find("a")
		if !ok {
			t.Fatal("node missing")
		}
		q.Enqueue(n)
		id, ok := q.dequeue(context.Background())
		if !ok || id != "a" {
			t.Fatalf("dequeued session = %q, want a", id)
		}
		q.process(context.Background(), id)
		<-sender.reminds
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
		t.Fatal("session still on sheet after abort")
	}
}

func TestReminderTextSubstitutesPlaceholders(t *testing.T) {
	got := ReminderText("已安静 %min 分钟\n第 %cnt/%max 次提醒", 300, 2, 10, "none")
	if !strings.HasPrefix(got, "已安静 5 分钟\n第 2/10 次提醒") {
		t.Errorf("ReminderText = %q, want rendered legacy prefix", got)
	}
	metadata := parseReminderMetadata(t, got)
	if metadata.CurrentCount != 2 || metadata.Limit != 10 {
		t.Fatalf("metadata = %+v, want count 2 and limit 10", metadata)
	}
}

func TestReminderTextPassesThroughWithoutPlaceholders(t *testing.T) {
	text := "多行\n提示语\n无占位符"
	got := ReminderText(text, 300, 2, 10, "none")
	if !strings.HasPrefix(got, text) {
		t.Errorf("ReminderText = %q, want custom text preserved", got)
	}
	metadata := parseReminderMetadata(t, got)
	if metadata.CurrentCount != 2 || metadata.Limit != 10 {
		t.Fatalf("metadata = %+v, want count 2 and limit 10", metadata)
	}
}

func TestReminderTextEmptyFallsBackToDefault(t *testing.T) {
	got := ReminderText("", 120, 1, 10, "none")
	metadata := parseReminderMetadata(t, got)
	if metadata.CurrentCount != 1 || metadata.Limit != 10 {
		t.Fatalf("metadata = %+v, want count 1 and limit 10", metadata)
	}
}

func TestReminderTextReplacesExistingMetadata(t *testing.T) {
	text := "custom\n" + ReminderMetadataPrefix + `{"currentCount":1,"limit":2} -->`
	got := ReminderText(text, 300, 4, 10, "none")
	if strings.Count(got, ReminderMetadataPrefix) != 1 {
		t.Fatalf("metadata marker count = %d, want 1", strings.Count(got, ReminderMetadataPrefix))
	}
	metadata := parseReminderMetadata(t, got)
	if metadata.CurrentCount != 4 || metadata.Limit != 10 {
		t.Fatalf("metadata = %+v, want count 4 and limit 10", metadata)
	}
}

type reminderMetadata struct {
	CurrentCount int `json:"currentCount"`
	Limit        int `json:"limit"`
}

func parseReminderMetadata(t *testing.T, text string) reminderMetadata {
	t.Helper()
	start := strings.Index(text, ReminderMetadataPrefix)
	if start < 0 {
		t.Fatalf("reminder metadata marker missing from %q", text)
	}
	start += len(ReminderMetadataPrefix)
	end := strings.Index(text[start:], " -->")
	if end < 0 {
		t.Fatalf("reminder metadata terminator missing from %q", text)
	}
	var metadata reminderMetadata
	if err := json.Unmarshal([]byte(text[start:start+end]), &metadata); err != nil {
		t.Fatalf("parse reminder metadata: %v", err)
	}
	return metadata
}
