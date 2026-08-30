// Package reminder implements the FIFO reminder queue that the Poller feeds.
// The queue serialises dispatch through a semaphore of two so at most two
// reminders are in flight at any time, across all eyes and trees.
package reminder

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/config"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// maxConcurrent caps the in-flight reminder sends.
const maxConcurrent = 2

const (
	reminderRetryBaseDelay = time.Second
	reminderRetryMaxDelay  = 30 * time.Second
	// WorkBuddy's gateway limits POST /api/v1/runs to 2 per minute; a 429
	// must back off past that window instead of retrying into the limiter.
	reminderRateLimitedDelay = 60 * time.Second
	// defaultFailSickCount is how many consecutive send failures (with backoff
	// between each) mark a session sick. app config overrides via
	// SetFailSickThreshold; config.DefaultReminderFailSickCount matches.
	defaultFailSickCount = 3
)

// Sender is the narrow view the Queue needs on the eye connection.
type Sender interface {
	// SendRemind dispatches a remind frame to the eye for the session.
	// suppressUntil is the unix-seconds cooldown deadline: the eye must not
	// execute another reminder for the session before it (duplicate-guard).
	SendRemind(ctx context.Context, sessionID, text string, suppressUntil int64) error
	// SendAbort dispatches an abort frame to the eye for the session.
	SendAbort(ctx context.Context, sessionID string) error
}

// SheetAPI is the narrow view the Queue needs on the activity sheet.
type SheetAPI interface {
	// Find re-fetches a node by ID; lets the queue see fresh state at dispatch time.
	Find(id string) (*sheet.Node, bool)
	// IncReminderedCount atomically increments the reminded count and returns the new value.
	IncReminderedCount(id string) int
	// MarkSick retains a node after the reminder cap and stops its lifecycle.
	MarkSick(id string, now int64)
	// SetLastRemindedAt records the timestamp of a successful reminder send.
	SetLastRemindedAt(id string, at int64)
}

// Logger is the structured-logging callback the Queue uses.
type Logger func(format string, args ...interface{})

// DecisionRecorder is the optional hook that records each system decision into
// the file-backed runtime log. agent is the caller label (e.g. "opencode"),
// sessionID may be empty for global decisions. Implemented by the runtime.Store.
type DecisionRecorder interface {
	AppendDecision(agent, sessionID, kind, text string)
}

// Queue is a thread-safe FIFO of session IDs awaiting reminder dispatch. Each
// session ID is enqueued at most once: a pending set deduplicates Enqueue calls
// so a quiet session that qualifies on every poll cycle cannot stack up
// duplicate reminders in the queue.
type Queue struct {
	sender    Sender
	sheet     SheetAPI
	limit     int
	tpl       string
	logf      Logger
	decisions DecisionRecorder
	activity  activitylog.Recorder
	// monitorEnabled, when non-nil, is the global monitoring gate (monitor
	// package): while it reports false, dequeued reminders are dropped instead
	// of dispatched. nil means monitoring is always on.
	monitorEnabled func() bool

	mu      sync.Mutex
	items   []string
	pending map[string]bool
	retries map[string]retryState
	wakeCh  chan struct{}
	now     func() time.Time
	// failSickCount is how many consecutive send failures (with backoff
	// between each) mark a session sick; 0 means the default.
	failSickCount int
}

type retryState struct {
	failures int
	retryAt  time.Time
}

// New constructs a Queue. limit is the per-session cap; pass <=0 to use 10.
func New(sender Sender, sh SheetAPI, limit int, logf Logger) *Queue {
	return NewWithTemplate(sender, sh, limit, "", logf)
}

// NewWithTemplate constructs a Queue whose reminder body is rendered from tpl.
// An empty tpl falls back to the canonical WOGO reminder wording.
func NewWithTemplate(sender Sender, sh SheetAPI, limit int, tpl string, logf Logger) *Queue {
	if logf == nil {
		logf = func(string, ...interface{}) {}
	}
	if limit <= 0 {
		limit = 10
	}
	return &Queue{
		sender:        sender,
		sheet:         sh,
		limit:         limit,
		tpl:           tpl,
		logf:          logf,
		pending:       make(map[string]bool),
		retries:       make(map[string]retryState),
		wakeCh:        make(chan struct{}, 1),
		now:           time.Now,
		failSickCount: defaultFailSickCount,
	}
}

// SetFailSickThreshold sets how many consecutive send failures (with backoff
// between each) mark the session sick. Values <= 0 keep the current setting.
func (q *Queue) SetFailSickThreshold(n int) {
	if n <= 0 {
		return
	}
	q.mu.Lock()
	q.failSickCount = n
	q.mu.Unlock()
}

// SetDecisionRecorder installs the optional runtime-log hook. Nil-safe: the
// queue runs identically without one.
func (q *Queue) SetDecisionRecorder(d DecisionRecorder) {
	q.decisions = d
}

func (q *Queue) SetActivityRecorder(recorder activitylog.Recorder) {
	q.activity = recorder
}

// SetMonitorEnabled installs the global monitoring gate: when it reports
// false, queued reminders are dropped at dispatch time instead of being sent.
// Nil-safe: without one the queue dispatches normally.
func (q *Queue) SetMonitorEnabled(f func() bool) {
	q.monitorEnabled = f
}

// SetTemplate installs the reminder body template used at dispatch time. An
// empty tpl falls back to the canonical WOGO wording on the next dispatch.
// Safe to call concurrently; takes effect on the next rendered reminder so
// updates to the on-disk config reach running queues without a restart.
func (q *Queue) SetTemplate(tpl string) {
	q.mu.Lock()
	q.tpl = tpl
	q.mu.Unlock()
}

// Enqueue adds a node to the queue. The node is read at dispatch time, not
// now, so a stale snapshot is fine; nil nodes and already-pending sessions
// are ignored.
func (q *Queue) Enqueue(n *sheet.Node) {
	if n == nil {
		return
	}
	q.mu.Lock()
	if q.pending[n.SessionID] {
		q.mu.Unlock()
		return
	}
	if retry, ok := q.retries[n.SessionID]; ok && q.now().Before(retry.retryAt) {
		q.mu.Unlock()
		return
	}
	q.pending[n.SessionID] = true
	q.items = append(q.items, n.SessionID)
	q.mu.Unlock()
	q.signal()
}

// Notify wakes the dispatcher; idempotent if no item is waiting.
func (q *Queue) Notify() {
	q.signal()
}

// signal is a non-blocking send to wakeCh.
func (q *Queue) signal() {
	select {
	case q.wakeCh <- struct{}{}:
	default:
	}
}

// Run blocks until ctx is cancelled, dispatching items through a semaphore
// of maxConcurrent. Spawn one goroutine per process; do not call Run twice.
func (q *Queue) Run(ctx context.Context) {
	sem := make(chan struct{}, maxConcurrent)
	for {
		id, ok := q.dequeue(ctx)
		if !ok {
			return
		}
		select {
		case sem <- struct{}{}:
		case <-ctx.Done():
			return
		}
		go func(id string) {
			defer func() { <-sem }()
			q.process(ctx, id)
		}(id)
	}
}

// dequeue pulls the next session ID, blocking until one is available or the
// context is cancelled.
func (q *Queue) dequeue(ctx context.Context) (string, bool) {
	for {
		q.mu.Lock()
		if len(q.items) > 0 {
			id := q.items[0]
			q.items = q.items[1:]
			q.mu.Unlock()
			return id, true
		}
		q.mu.Unlock()
		select {
		case <-q.wakeCh:
		case <-ctx.Done():
			return "", false
		}
	}
}

func (q *Queue) process(ctx context.Context, sessionID string) {
	defer func() {
		q.mu.Lock()
		delete(q.pending, sessionID)
		q.mu.Unlock()
	}()
	// Global monitoring gate: a reminder that was enqueued just before the
	// switch flipped off is dropped here instead of dispatched. The poller
	// stops enqueueing while the switch is off, so this only covers in-flight
	// items; it is not a retry.
	if q.monitorEnabled != nil && !q.monitorEnabled() {
		if q.decisions != nil {
			q.decisions.AppendDecision("", sessionID, "remind_skip", "monitor off")
		}
		return
	}
	node, ok := q.sheet.Find(sessionID)
	if !ok {
		// Node was removed between enqueue and dispatch (stopped, aborted, pruned).
		return
	}
	if node.State != sheet.StateRunning {
		// Stopped and sick sessions are exempt from reminders; the poller evicts them.
		return
	}

	nextCount := node.ReminderedCount + 1
	if nextCount > q.limit {
		if q.decisions != nil {
			q.decisions.AppendDecision("", sessionID, "remind_skip", fmt.Sprintf("count=%d limit=%d", nextCount, q.limit))
		}
		return
	}

	// The first dispatch of a reminding episode records the transition from
	// quiet-running into reminding. Written here (not by the poller) so the
	// log gets exactly one record per actual send attempt and the entry
	// always precedes the send_reminding success/failure record.
	if node.ReminderedCount == 0 {
		q.recordActivity(sessionID, activitylog.ActionTimeoutNoActivity, activitylog.ResultNone, "")
	}

	text := ReminderText(q.tpl, node.QuietSeconds, nextCount, q.limit, "none")

	// The eye duplicate-guard window: no further reminder for this session
	// may be executed before now + the session's own quiet threshold. The
	// cooldown follows the user's custom /boss N value (node.QuietSeconds).
	suppressUntil := q.now().Unix() + int64(node.QuietSeconds)

	sendCtx, sendCancel := context.WithTimeout(ctx, 10*time.Second)
	if err := q.sender.SendRemind(sendCtx, sessionID, text, suppressUntil); err != nil {
		sendCancel()
		q.recordFailure(sessionID, err)
		q.recordActivity(sessionID, q.remindAction(nextCount), activitylog.ResultFailure, err.Error())
		if q.decisions != nil {
			q.decisions.AppendDecision("", sessionID, "remind_send_failed", err.Error())
		}
		q.logf("reminder: %s: send failed: %v", sessionID, err)
		return
	}
	sendCancel()
	newCount := q.sheet.IncReminderedCount(sessionID)
	q.sheet.SetLastRemindedAt(sessionID, q.now().Unix())
	q.clearFailure(sessionID)
	q.recordActivity(sessionID, q.remindAction(newCount), activitylog.ResultSuccess, fmt.Sprintf("count=%d limit=%d", newCount, q.limit))
	if q.decisions != nil {
		q.decisions.AppendDecision("", sessionID, "remind_sent", fmt.Sprintf("count=%d limit=%d", newCount, q.limit))
	}
	if newCount < q.limit {
		return
	}

	// Cap reached: send abort and retain the session as sick.
	abCtx, abCancel := context.WithTimeout(ctx, 10*time.Second)
	abortResult := activitylog.ResultSuccess
	abortDetail := ""
	if err := q.sender.SendAbort(abCtx, sessionID); err != nil {
		q.logf("reminder: %s: abort failed: %v", sessionID, err)
		abortResult = activitylog.ResultFailure
		abortDetail = err.Error()
	}
	abCancel()
	q.sheet.MarkSick(sessionID, q.now().Unix())
	q.recordActivity(sessionID, activitylog.ActionSendAbort, abortResult, abortDetail)
	if q.decisions != nil {
		q.decisions.AppendDecision("", sessionID, "remind_aborted", "limit reached")
	}
}

func (q *Queue) remindAction(count int) string {
	if count >= q.limit {
		return activitylog.ActionSendRemindingMax
	}
	return activitylog.ActionSendReminding
}

func (q *Queue) recordActivity(sessionID, action, result, detail string) {
	if q.activity == nil {
		return
	}
	node, _ := q.sheet.Find(sessionID)
	q.activity.Record(activitylog.Record{SessionID: sessionID, Origin: activitylog.OriginCenter, Action: action, Result: result, Detail: detail, Snapshot: activitylog.SnapshotFromNode(node, q.limit)})
}

func (q *Queue) recordFailure(sessionID string, sendErr error) {
	rateLimited := sendErr != nil && strings.Contains(sendErr.Error(), "RATE_LIMITED")
	q.mu.Lock()
	retry := q.retries[sessionID]
	delay := reminderRetryBaseDelay
	if rateLimited {
		// WorkBuddy's gateway throttles POST /api/v1/runs to 2/min; back off
		// past that window without counting toward the sick threshold: rate
		// limits are transient, unlike a dead eye connection.
		delay = reminderRateLimitedDelay
	} else {
		retry.failures++
		for i := 1; i < retry.failures && delay < reminderRetryMaxDelay; i++ {
			delay *= 2
			if delay > reminderRetryMaxDelay {
				delay = reminderRetryMaxDelay
			}
		}
	}
	retry.retryAt = q.now().Add(delay)
	q.retries[sessionID] = retry
	failures := retry.failures
	threshold := q.failSickCount
	if threshold <= 0 {
		threshold = defaultFailSickCount
	}
	q.mu.Unlock()

	if !rateLimited && failures >= threshold {
		q.markSickAfterSendFailures(sessionID, failures)
	}
}

// markSickAfterSendFailures turns a session sick once its reminder sends have
// failed enough consecutive times (spaced by backoff). The sick state stops
// the reminder loop, frees the parent's frozen clock (a sick child is not a
// live child), and the session leaves the sheet after the stop grace period.
func (q *Queue) markSickAfterSendFailures(sessionID string, failures int) {
	q.sheet.MarkSick(sessionID, q.now().Unix())
	q.clearFailure(sessionID)
	detail := fmt.Sprintf("send failed %d times in a row", failures)
	if q.decisions != nil {
		q.decisions.AppendDecision("", sessionID, "remind_sick", detail)
	}
	q.logf("reminder: %s: marked sick after %d consecutive send failures", sessionID, failures)
}

func (q *Queue) clearFailure(sessionID string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	delete(q.retries, sessionID)
}

// ReminderText renders the reminder body from tpl. Each placeholder is
// substituted independently: %min (quiet minutes), %cnt (current reminder
// count), %max (per-session limit), %abort (aborted-sessions list). A tpl
// with none of these is preserved verbatim. An empty tpl uses the canonical
// wording. Exposed for tests and so other surfaces can reuse the rendering.
func ReminderText(tpl string, quietSec, remindedCount, limit int, aborted string) string {
	minutes := quietSec / 60
	if minutes < 1 {
		minutes = 1
	}
	if tpl == "" {
		tpl = config.DefaultReminderText
	}
	if aborted == "" {
		aborted = "none"
	}
	rendered := tpl
	rendered = strings.ReplaceAll(rendered, "%min", strconv.Itoa(minutes))
	rendered = strings.ReplaceAll(rendered, "%cnt", strconv.Itoa(remindedCount))
	rendered = strings.ReplaceAll(rendered, "%max", strconv.Itoa(limit))
	rendered = strings.ReplaceAll(rendered, "%abort", aborted)
	return rendered
}
