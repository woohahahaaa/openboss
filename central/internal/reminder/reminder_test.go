package reminder

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/sheet"
)

// fakeSender records remind/abort calls on buffered channels.
type fakeSender struct {
	reminds chan string
	aborts  chan string
}

func (f *fakeSender) SendRemind(_ context.Context, sessionID, text string) error {
	f.reminds <- sessionID + "|" + text
	return nil
}

func (f *fakeSender) SendAbort(_ context.Context, sessionID string) error {
	f.aborts <- sessionID
	return nil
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
	sh.UpsertActive("a", "", 1000)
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
	sh.UpsertActive("a", "", 1000)
	q, sender := newTestQueue(sh, 3)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go q.Run(ctx)

	for i, want := range []string{"This is reminder 1/3", "This is reminder 2/3"} {
		n, ok := sh.Find("a")
		if !ok {
			t.Fatal("node missing")
		}
		q.Enqueue(n) // pending released after previous dispatch
		select {
		case got := <-sender.reminds:
			if !strings.Contains(got, want) {
				t.Fatalf("dispatch %d text = %q, want it to contain %q", i, got, want)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("dispatch %d never arrived", i)
		}
	}
}

func TestProcessSkipsPausedSession(t *testing.T) {
	sh := sheet.New(1, nil)
	sh.UpsertActive("a", "", 1000)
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
	sh.UpsertActive("a", "", 1000)
	q, sender := newTestQueue(sh, 2)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go q.Run(ctx)

	for i := 0; i < 2; i++ {
		n, ok := sh.Find("a")
		if !ok {
			t.Fatal("node missing")
		}
		q.Enqueue(n)
		select {
		case <-sender.reminds:
		case <-time.After(2 * time.Second):
			t.Fatalf("reminder %d never arrived", i+1)
		}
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
	got := ReminderText("已安静 %d 分钟\n第 %d/%d 次提醒", 300, 2, 10, "none")
	want := "已安静 5 分钟\n第 2/10 次提醒"
	if got != want {
		t.Errorf("ReminderText = %q, want %q", got, want)
	}
}

func TestReminderTextPassesThroughWithoutPlaceholders(t *testing.T) {
	text := "多行\n提示语\n无占位符"
	if got := ReminderText(text, 300, 2, 10, "none"); got != text {
		t.Errorf("ReminderText = %q, want passthrough %q", got, text)
	}
}

func TestReminderTextEmptyFallsBackToDefault(t *testing.T) {
	got := ReminderText("", 120, 1, 10, "none")
	if !strings.Contains(got, "made no real progress for 2 minutes") {
		t.Errorf("default reminder text = %q, want it to contain the quiet notice", got)
	}
	if !strings.Contains(got, "This is reminder 1/10") {
		t.Errorf("default reminder text = %q, want it to contain the count line", got)
	}
}
