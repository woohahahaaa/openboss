package reminder

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// seedActive replaced the deleted activity writer in fixtures: it wires the
// node chain through the live state-neutral observer and stamps the activity
// clock (the observer itself never moves it). The canvas-written lifecycle
// class is stamped too — the queue gate reads only the stored class, so a
// fixture that models "the canvas saw activity" must carry it (production
// rows get it from the canvas's working 写入值).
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

// fakeSender records remind calls on a buffered channel.
type fakeSender struct {
	reminds   chan string
	remindErr error
}

func (f *fakeSender) SendRemind(_ context.Context, sessionID, text string, _ int64) error {
	f.reminds <- sessionID + "|" + text
	return f.remindErr
}

func newTestQueue(sh *sheet.Sheet, limit int) (*Queue, *fakeSender) {
	sender := &fakeSender{
		reminds: make(chan string, 16),
	}
	return New(sender, sh, limit, nil), sender
}

func TestEnqueueDeduplicatesPendingSession(t *testing.T) {
	sh := sheet.New(1, nil)
	seedActive(sh, "a", nil, 1000)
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
	seedActive(sh, "a", nil, 1000)
	q, sender := newTestQueue(sh, 3)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go q.Run(ctx)

	for i := range 2 {
		n, ok := sh.Find("a")
		if !ok {
			t.Fatal("node missing")
		}
		q.Enqueue(n) // pending released after previous dispatch
		select {
		case got := <-sender.reminds:
			if !strings.Contains(got, "[openboss]") {
				t.Fatalf("dispatch %d payload = %q, want reminder text", i, got)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("dispatch %d never arrived", i)
		}
		waitForPendingClear(t, q, "a")
	}
}

// waitForPendingClear blocks until the queue's pending set no longer contains
// sessionID. The dispatch goroutine only clears the pending entry after the
// send returns, so re-enqueueing immediately after observing the send can
// otherwise be swallowed by the still-pending entry — a test race, not a
// queue bug (Enqueue's dedup is the intended behavior).
func waitForPendingClear(t *testing.T, q *Queue, sessionID string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		q.mu.Lock()
		pending := q.pending[sessionID]
		q.mu.Unlock()
		if !pending {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("pending %q never cleared", sessionID)
}

func TestProcessSkipsStoppedSession(t *testing.T) {
	sh := sheet.New(1, nil)
	seedActive(sh, "a", nil, 1000)
	// 停止行按画布 停止写入值 的字段直接盖：Go 侧停止写手已删除，行上的停止
	// 痕迹（state + terminal 类别）就是画布写入的那一份。
	if n, ok := sh.Find("a"); ok {
		n.State = "stopped"
		n.StateClass = sheet.StateClassTerminal
		n.EndAt = 2000
	}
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
		t.Fatalf("stopped session got a reminder: %q", got)
	case <-time.After(200 * time.Millisecond):
	}
}

func TestProcessSkipsErrorAndDeletedSessions(t *testing.T) {
	for _, state := range []string{"system_error", "deleted"} {
		// Given
		sh := sheet.New(1, nil)
		seedActive(sh, "a", nil, 1000)
		// The canvas owns the error/deleted transitions now; seed the row
		// directly (the same class the canvas error/deleted branches write).
		n, _ := sh.Find("a")
		if state == "system_error" {
			n.State = "system_error"
			n.StateClass = sheet.StateClassTerminal
		} else {
			n.State = "deleted"
			n.StateClass = sheet.StateClassTerminal
		}
		q, sender := newTestQueue(sh, 3)

		// When
		q.Enqueue(n)
		id, ok := q.dequeue(context.Background())
		if !ok {
			t.Fatal("queued reminder missing")
		}
		q.process(context.Background(), id)

		// Then
		select {
		case got := <-sender.reminds:
			t.Fatalf("%s session got reminder: %q", state, got)
		default:
		}
	}
}

func TestReminderLimitStopsRemindingAndMarksSickWithoutAbort(t *testing.T) {
	sh := sheet.New(1, nil)
	seedActive(sh, "a", nil, 1000)
	q, sender := newTestQueue(sh, 2)
	// The cap transition is a canvas event now: wire the real canvas so the
	// sick write lands exactly like production.
	q.SetStateDispatch(newCanvasDispatcher(t, sh))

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

	// Cap reached: the canvas sick branch retains the session on the sheet as
	// sick (no abort — the agent task keeps running), classless so it drops out
	// of the parent's live-child reconciliation, with the count at the limit.
	n, ok := sh.Find("a")
	if !ok || n.EndAt == 0 || n.ReminderedCount != 2 {
		t.Fatal("session should stay on sheet as sick with count at the limit after cap")
	}
	if n.State != "sick" || n.StateClass != "" || n.Freezing == 0 {
		t.Fatalf("canvas sick 写入值未落在画布事件路径上：state=%q class=%q freezing=%d",
			n.State, n.StateClass, n.Freezing)
	}

	// The reminder loop is over: a further enqueue must not dispatch anything
	// (the canvas sick write is what made the row exempt — classless).
	n, _ = sh.Find("a")
	q.Enqueue(n)
	id, ok := q.dequeue(context.Background())
	if !ok || id != "a" {
		t.Fatalf("dequeued session = %q, want a", id)
	}
	q.process(context.Background(), id)
	select {
	case got := <-sender.reminds:
		t.Fatalf("reminder sent after cap: %q", got)
	default:
	}
	// Still sick after the extra dispatch attempt: the cap event is idempotent.
	if final, _ := sh.Find("a"); final.State != "sick" {
		t.Fatalf("sick session changed state after cap: %q, want %q", final.State, "sick")
	}
}

func TestReminderTextSubstitutesPlaceholders(t *testing.T) {
	got := ReminderText("已安静 %min 分钟\n第 %cnt/%max 次提醒", 300, 2, 10)
	if !strings.HasPrefix(got, "已安静 5 分钟\n第 2/10 次提醒") {
		t.Errorf("ReminderText = %q, want rendered legacy prefix", got)
	}
	if strings.Contains(got, "wogo-reminder-metadata") {
		t.Errorf("ReminderText = %q, want no metadata line", got)
	}
}

func TestReminderTextSubstitutesSheetKeyPlaceholders(t *testing.T) {
	got := ReminderText("安静 %quietSeconds 秒\n第 %reminderedCount/%max 次", 300, 2, 10)
	if !strings.HasPrefix(got, "安静 300 秒\n第 2/10 次") {
		t.Errorf("ReminderText = %q, want sheet-key placeholders rendered", got)
	}
}

func TestReminderTextSubstitutesActivityVocabularyPlaceholders(t *testing.T) {
	got := ReminderText("这是本轮的 %reminderedCount/%reminderLimit 次提醒", 300, 2, 10)
	if !strings.HasPrefix(got, "这是本轮的 2/10 次提醒") {
		t.Errorf("ReminderText = %q, want activity-vocabulary placeholders rendered", got)
	}
}

func TestReminderTextPassesThroughWithoutPlaceholders(t *testing.T) {
	text := "多行\n提示语\n无占位符"
	got := ReminderText(text, 300, 2, 10)
	if !strings.HasPrefix(got, text) {
		t.Errorf("ReminderText = %q, want custom text preserved", got)
	}
}

func TestReminderTextEmptyFallsBackToDefault(t *testing.T) {
	got := ReminderText("", 120, 1, 10)
	if !strings.HasPrefix(got, "[openboss]") {
		t.Errorf("ReminderText = %q, want default template", got)
	}
}

func TestReminderTextKeepsExistingMetadataAsPlainText(t *testing.T) {
	text := "custom\n" + `<!-- wogo-reminder-metadata {"currentCount":1,"limit":2} -->`
	got := ReminderText(text, 300, 4, 10)
	// The marker in the user template is plain content now; it is not
	// rewritten to the live count/limit.
	if got != text {
		t.Fatalf("ReminderText = %q, want template preserved as-is", got)
	}
}

// TestProcessGateWhenMonitoringOff asserts the global monitoring gate drops
// queued reminders at dispatch time: an item enqueued just before the switch
// flipped off is not sent to the eye.
func TestProcessGateWhenMonitoringOff(t *testing.T) {
	sh := sheet.New(1, nil)
	seedActive(sh, "a", nil, 1000)
	n, ok := sh.Find("a")
	if !ok {
		t.Fatal("node missing")
	}
	q, sender := newTestQueue(sh, 3)
	q.SetMonitorEnabled(func() bool { return false })

	q.Enqueue(n)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go q.Run(ctx)

	select {
	case id := <-sender.reminds:
		t.Fatalf("monitoring off must not dispatch reminders, got %q", id)
	case <-time.After(200 * time.Millisecond):
	}
}

// TestSendFailuresMarkRemindFailedAfterThreshold asserts that enough
// consecutive send failures (spaced by the queue's 10-second retry gate)
// put the session into the failed-in-reminding state — a stopped substate,
// not sick — stopping the failure/retry loop that would otherwise run
// forever without advancing the reminder count.
func TestSendFailuresMarkRemindFailedAfterThreshold(t *testing.T) {
	sh := sheet.New(1, nil)
	seedActive(sh, "a", nil, 1000)
	q, sender := newTestQueue(sh, 3)
	// The threshold transition is a canvas event now: wire the real canvas so
	// the remind_failed write lands exactly like production.
	q.SetStateDispatch(newCanvasDispatcher(t, sh))
	sender.remindErr = errors.New("wsserver: no eye connected")

	for i := 0; i < 3; i++ {
		q.process(context.Background(), "a")
	}

	n, ok := sh.Find("a")
	if !ok {
		t.Fatal("node missing")
	}
	if n.State != "remind_failed" || n.EndAt == 0 {
		t.Fatalf("state = %s endAt=%d, want failed-in-reminding after consecutive failures", n.State, n.EndAt)
	}
	if n.StateClass != sheet.StateClassTerminal || n.Freezing == 0 {
		t.Fatalf("canvas remind_failed 写入值未落在画布事件路径上：class=%q freezing=%d",
			n.StateClass, n.Freezing)
	}
	q.mu.Lock()
	_, stillRetrying := q.retries["a"]
	q.mu.Unlock()
	if stillRetrying {
		t.Fatal("retry state must be cleared after the remind-failed transition")
	}

	// Drain the failure attempts: fakeSender buffers every SendRemind call
	// even when it returns the error, so they must not be mistaken for a
	// post-transition dispatch below.
	for len(sender.reminds) > 0 {
		<-sender.reminds
	}

	// A failed-in-reminding session must not receive further reminders.
	q.Enqueue(n)
	id, ok := q.dequeue(context.Background())
	if !ok || id != "a" {
		t.Fatalf("dequeued session = %q, want a", id)
	}
	q.process(context.Background(), id)
	select {
	case got := <-sender.reminds:
		t.Fatalf("failed-in-reminding session got another reminder: %q", got)
	case <-time.After(200 * time.Millisecond):
	}
}

// TestRequeueIfDueReaddsAfterRetryWindow asserts the retry gate only lets a
// session back into the queue once its 10-second retry window has elapsed:
// retries are naturally spaced 10s apart instead of firing back-to-back.
func TestRequeueIfDueHonoursRetryWindow(t *testing.T) {
	sh := sheet.New(1, nil)
	seedActive(sh, "a", nil, 1000)
	q, _ := newTestQueue(sh, 3)
	fakeNow := time.Unix(1000, 0)
	q.now = func() time.Time { return fakeNow }

	// First failure arms retryAt = fakeNow + 10s; collecting the retry entry.
	q.mu.Lock()
	q.retries["a"] = retryState{failures: 1, retryAt: fakeNow.Add(10 * time.Second)}
	q.mu.Unlock()

	q.requeueIfDue("a")
	q.mu.Lock()
	queued := len(q.items)
	q.mu.Unlock()
	if queued != 0 {
		t.Fatalf("requeue inside retry window accepted %d items, want 0", queued)
	}

	fakeNow = fakeNow.Add(10*time.Second + time.Second)
	q.requeueIfDue("a")
	q.mu.Lock()
	queued = len(q.items)
	pending := q.pending["a"]
	q.mu.Unlock()
	if queued != 1 || !pending {
		t.Fatalf("requeue after retry window = queued:%d pending:%v, want 1/true", queued, pending)
	}
}

// TestEnqueueRespectsRetryBackoff asserts the queue rejects re-enqueueing a
// session whose last send failed: the retry only lands after the 10-second
// backoff delay, so consecutive failures are naturally spaced apart instead
// of firing back-to-back on every poll cycle.
func TestEnqueueRespectsRetryBackoff(t *testing.T) {
	sh := sheet.New(1, nil)
	seedActive(sh, "a", nil, 1000)
	q, sender := newTestQueue(sh, 3)
	sender.remindErr = errors.New("no eye connected")

	q.process(context.Background(), "a") // first failure arms retryAt = now+10s

	n, _ := sh.Find("a")
	q.Enqueue(n)
	q.mu.Lock()
	queued := len(q.items)
	q.mu.Unlock()
	if queued != 0 {
		t.Fatalf("enqueue during backoff window accepted %d items, want 0", queued)
	}
}

// TestRateLimitedFailuresDoNotCountTowardFailed asserts WorkBuddy-style 429s
// keep the session running: rate limits are transient, so they back off long
// (60s) but never put the session into the failed-in-reminding state.
func TestRateLimitedFailuresDoNotCountTowardFailed(t *testing.T) {
	sh := sheet.New(1, nil)
	seedActive(sh, "a", nil, 1000)
	// 画布写下的在跑元组：Go 创建行不再写状态，这条断言要验的是限流不落终结态。
	if n, ok := sh.Find("a"); ok {
		n.State = "working"
		n.StateClass = sheet.StateClassActive
	}
	q, sender := newTestQueue(sh, 3)
	sender.remindErr = errors.New("RATE_LIMITED")

	for i := 0; i < 5; i++ {
		q.process(context.Background(), "a")
	}

	n, ok := sh.Find("a")
	if !ok {
		t.Fatal("node missing")
	}
	if n.State != "working" || n.EndAt != 0 {
		t.Fatalf("rate-limited session state = %s endAt=%d, want working", n.State, n.EndAt)
	}
}

// fakeForceSender upgrades fakeSender with the forced-dispatch hook so tests
// can observe which send path the queue picked.
type fakeForceSender struct {
	fakeSender
	forced chan string
}

func (f *fakeForceSender) SendRemindForce(_ context.Context, sessionID, text string, _ int64) error {
	f.forced <- sessionID + "|" + text
	return nil
}

// TestEnqueueForcedDispatchesThroughForcePath asserts a manual re-trigger
// (EnqueueForced) makes the queue use SendRemindForce — the frame must bypass
// the eye-side duplicate-guard window — and that the flag is consumed after
// one dispatch, so follow-up automatic dispatches stay unforced.
func TestEnqueueForcedDispatchesThroughForcePath(t *testing.T) {
	sh := sheet.New(1, nil)
	seedActive(sh, "a", nil, 1000)
	base := &fakeSender{reminds: make(chan string, 8)}
	sender := &fakeForceSender{fakeSender: *base, forced: make(chan string, 8)}
	q := New(sender, sh, 3, nil)
	n, ok := sh.Find("a")
	if !ok {
		t.Fatal("node missing")
	}

	q.EnqueueForced(n)
	q.process(context.Background(), "a")

	select {
	case got := <-sender.forced:
		if session, _, ok := strings.Cut(got, "|"); !ok || session != "a" {
			t.Fatalf("forced dispatch = %q, want session a", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("forced dispatch did not use SendRemindForce")
	}

	q.Enqueue(n)
	q.process(context.Background(), "a")
	select {
	case <-sender.reminds:
	case <-time.After(2 * time.Second):
		t.Fatal("plain dispatch missing")
	}
	select {
	case extra := <-sender.forced:
		t.Fatalf("plain dispatch wrongly forced: %q", extra)
	case <-time.After(200 * time.Millisecond):
	}
}
