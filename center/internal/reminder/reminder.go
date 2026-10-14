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
	"github.com/woohahahaaa/wogo/center/internal/debuglog"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// maxConcurrent caps the in-flight reminder sends.
const maxConcurrent = 2

const (
	// reminderRetryDelay is how long a failed reminder send waits before the
	// queue retries it. Fixed at 10 seconds per the design: up to
	// failSickCount attempts in total, spaced 10s apart.
	reminderRetryDelay = 10 * time.Second
	// WorkBuddy's gateway limits POST /api/v1/runs to 2 per minute; a 429
	// must back off past that window instead of retrying into the limiter.
	reminderRateLimitedDelay = 60 * time.Second
	// defaultFailSickCount is how many consecutive send failures (spaced
	// 10 seconds apart) put a session in the failed-in-reminding state.
	// app config overrides via SetFailSickThreshold;
	// config.DefaultReminderFailSickCount matches.
	defaultFailSickCount = 3
)

// Sender is the narrow view the Queue needs on the eye connection.
type Sender interface {
	// SendRemind dispatches a remind frame to the eye for the session.
	// suppressUntil is the unix-seconds cooldown deadline: the eye must not
	// execute another reminder for the session before it (duplicate-guard).
	SendRemind(ctx context.Context, sessionID, text string, suppressUntil int64) error
}

// forceRemindSender is an optional Sender upgrade used for forced dispatches
// (manual re-triggers from the session UI): the frame carries the eye-side
// duplicate-guard bypass flag so it reaches the host even inside an
// already-open suppress window. Senders without it fall back to SendRemind.
type forceRemindSender interface {
	SendRemindForce(ctx context.Context, sessionID, text string, suppressUntil int64) error
}

// SheetAPI is the narrow view the Queue needs on the activity sheet.
// State writes are not part of it: the terminal reminder transitions (cap
// reached → sick, send failures exceeded → remind_failed) are canvas events
// dispatched through the StateDispatcher — the drawn flow owns every state
// write. Only the queue's own bookkeeping (counts, cooldowns) is written to
// the sheet.
type SheetAPI interface {
	// Find resolves a node for the activity-log snapshot attached to a
	// dispatch record; a missing node yields a nil snapshot. Dispatch itself
	// never consults it.
	Find(id string) (*sheet.Node, bool)
	// IncReminderedCount atomically increments the reminded count and returns the new value.
	IncReminderedCount(id string) int
	// SetLastRemindedAt records the timestamp of a successful reminder send.
	SetLastRemindedAt(id string, at int64)
}

// Logger is the structured-logging callback the Queue uses.
type Logger func(format string, args ...interface{})

// DecisionRecorder is the optional hook that records each system decision
// into the unified debug log. agent is the caller label (e.g. "opencode"),
// sessionID may be empty for global decisions. Implemented by the
// debuglog.Log.
type DecisionRecorder interface {
	AppendDecision(agent, sessionID, kind, text string)
}

// Queue is a thread-safe FIFO of reminder dispatches. Each session ID is
// enqueued at most once: a pending set deduplicates Enqueue calls so a quiet
// session that qualifies on every poll cycle cannot stack up duplicate
// reminders in the queue. Each item carries the sheet facts the canvas saw at
// enqueue time; dispatch never re-reads the sheet.
type Queue struct {
	sender    Sender
	sheet     SheetAPI
	limit     int
	tpl       string
	logf      Logger
	decisions DecisionRecorder
	activity  activitylog.Recorder
	// dispatchState hands a terminal transition to the canvas as an event
	// (reminder_sick / remind_failed): the drawn flow owns the state write.
	// nil = no canvas wired; the queue keeps its bookkeeping and logs the gap.
	dispatchState func(sessionID, eventType string)

	mu      sync.Mutex
	items   []queueItem
	pending map[string]bool
	// forced marks sessions whose pending item must bypass the eye-side
	// duplicate-guard window (manual re-trigger from the session UI). Set by
	// EnqueueForced, consumed and cleared at dispatch time.
	forced  map[string]bool
	retries map[string]retryState
	wakeCh  chan struct{}
	now     func() time.Time
	// failSickCount is how many consecutive send failures (spaced 10 seconds
	// apart) put the session in the failed-in-reminding state; 0 means the
	// default.
	failSickCount int
}

// queueItem is one dispatch payload: the session plus the row facts the canvas
// saw when it decided to enqueue. Dispatch renders, counts and sends from this
// snapshot alone — it never re-reads the sheet, because the canvas judged the
// enqueue (its 静默提醒 condition chain and cap condition gate it) and a row
// that leaves the sheet afterwards must not cancel the send.
type queueItem struct {
	sessionID       string
	quietSeconds    int
	reminderedCount int
	agent           string
}

// itemFromNode snapshots the facts the dispatch path needs from a sheet node.
func itemFromNode(n *sheet.Node) queueItem {
	return queueItem{
		sessionID:       n.SessionID,
		quietSeconds:    n.QuietSeconds,
		reminderedCount: n.ReminderedCount,
		agent:           n.Agent,
	}
}

type retryState struct {
	failures int
	retryAt  time.Time
	// item is the dispatch payload to re-send once the retry window elapses:
	// the original enqueue snapshot, so a retry never re-reads the sheet.
	item queueItem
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
		forced:        make(map[string]bool),
		retries:       make(map[string]retryState),
		wakeCh:        make(chan struct{}, 1),
		now:           time.Now,
		failSickCount: defaultFailSickCount,
	}
}

// SetFailSickThreshold sets how many consecutive send failures (spaced 10
// seconds apart) put the session in the failed-in-reminding state. Values
// <= 0 keep the current setting.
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

// SetStateDispatch installs the callback that hands the queue's terminal
// transitions to the canvas: eventType reminder_sick when the per-session
// reminder cap is reached, remind_failed when the send-failure threshold is
// hit. The queue decides when (its bookkeeping is unchanged) and the drawn
// flow writes what. Nil-safe: without one the decision is logged and no state
// is written — Go never falls back to a direct state write.
func (q *Queue) SetStateDispatch(fn func(sessionID, eventType string)) {
	q.dispatchState = fn
}

// dispatch hands one state event to the canvas; without a wired dispatcher
// the decision is logged so the lost transition is visible, never written
// from here.
func (q *Queue) dispatch(sessionID, eventType string) {
	if q.dispatchState == nil {
		q.logf("reminder: %s: no canvas state dispatch wired, %s not written", sessionID, eventType)
		return
	}
	q.dispatchState(sessionID, eventType)
}

// SetTemplate installs the reminder body template used at dispatch time. An
// empty tpl falls back to the canonical WOGO wording on the next dispatch.
// Safe to call concurrently; takes effect on the next rendered reminder so
// updates to the on-disk config reach working queues without a restart.
func (q *Queue) SetTemplate(tpl string) {
	q.mu.Lock()
	q.tpl = tpl
	q.mu.Unlock()
}

// Enqueue adds a node to the queue. The node's reminder facts are captured
// into the dispatch payload now — dispatch never re-reads the sheet — so a
// stale snapshot is fine; nil nodes and already-pending sessions are ignored.
func (q *Queue) Enqueue(n *sheet.Node) {
	if n == nil {
		return
	}
	it := itemFromNode(n)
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
	q.items = append(q.items, it)
	q.mu.Unlock()
	q.signal()
}

// EnqueueForced adds a node whose dispatch must bypass the eye-side
// duplicate-guard window (extend.forceReminder): a manual re-trigger from the
// session UI is explicit human intent, so it reaches the host even while a
// suppress window from an earlier reminder is still open. Dedup rules match
// Enqueue; an item already pending is upgraded to forced in place.
func (q *Queue) EnqueueForced(n *sheet.Node) {
	if n == nil {
		return
	}
	it := itemFromNode(n)
	q.mu.Lock()
	if q.pending[n.SessionID] {
		q.forced[n.SessionID] = true
		q.mu.Unlock()
		return
	}
	if retry, ok := q.retries[n.SessionID]; ok && q.now().Before(retry.retryAt) {
		// Inside a send-retry window: mark the eventual dispatch forced and
		// let the retry timer requeue it.
		q.forced[n.SessionID] = true
		q.mu.Unlock()
		return
	}
	q.pending[n.SessionID] = true
	q.forced[n.SessionID] = true
	q.items = append(q.items, it)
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
		it, ok := q.dequeue(ctx)
		if !ok {
			return
		}
		select {
		case sem <- struct{}{}:
		case <-ctx.Done():
			return
		}
		go func(it queueItem) {
			defer func() { <-sem }()
			q.process(ctx, it)
		}(it)
	}
}

// dequeue pulls the next dispatch payload, blocking until one is available or
// the context is cancelled.
func (q *Queue) dequeue(ctx context.Context) (queueItem, bool) {
	for {
		q.mu.Lock()
		if len(q.items) > 0 {
			it := q.items[0]
			q.items = q.items[1:]
			q.mu.Unlock()
			return it, true
		}
		q.mu.Unlock()
		select {
		case <-q.wakeCh:
		case <-ctx.Done():
			return queueItem{}, false
		}
	}
}

// process dispatches one queued reminder. It contains no re-check: the canvas
// judged the enqueue (its 静默提醒 condition chain and cap condition gate it),
// so a row that left the sheet between enqueue and dispatch does not cancel
// the send — the counter write is simply a no-op. Everything the text, the
// cooldown and the bookkeeping need comes from the payload captured at
// enqueue time.
func (q *Queue) process(ctx context.Context, it queueItem) {
	sessionID := it.sessionID
	forced := false
	defer func() {
		q.mu.Lock()
		delete(q.pending, sessionID)
		delete(q.forced, sessionID)
		q.mu.Unlock()
	}()
	q.mu.Lock()
	forced = q.forced[sessionID]
	q.mu.Unlock()

	nextCount := it.reminderedCount + 1

	// The first dispatch of a reminding episode records the transition from
	// quiet-working into reminding. Written here (not by the poller) so the
	// log gets exactly one record per actual send attempt and the entry
	// always precedes the send_reminding success/failure record.
	if it.reminderedCount == 0 {
		q.recordActivity(sessionID, activitylog.ActionTimeoutNoActivity, activitylog.ResultNone, "")
		if q.decisions != nil {
			q.decisions.AppendDecision(it.agent, sessionID, "timeout_no_activity", "")
		}
	}

	// 渲染传「已发次数」（sheet 存储语义）：ReminderText 的显示口径 +1，
	// 首条提醒读 1/N。
	text := ReminderText(q.tpl, it.quietSeconds, it.reminderedCount, q.limit)

	// The eye duplicate-guard window: no further reminder for this session
	// may be executed before now + the session's own quiet threshold. The
	// cooldown follows the user's custom /boss N value captured at enqueue.
	suppressUntil := q.now().Unix() + int64(it.quietSeconds)

	sendCtx, sendCancel := context.WithTimeout(ctx, 10*time.Second)
	sendErr := q.dispatchRemind(sendCtx, sessionID, text, suppressUntil, forced)
	sendCancel()
	if sendErr != nil {
		terminal := q.recordFailure(sessionID, it, sendErr)
		q.recordActivity(sessionID, q.remindAction(nextCount), activitylog.ResultFailure, sendErr.Error())
		if q.decisions != nil {
			q.decisions.AppendDecision("", sessionID, "remind_send_failed", sendErr.Error())
		}
		q.logf("reminder: %s: send failed: %v", sessionID, sendErr)
		if !terminal {
			q.scheduleSendRetry(ctx, sessionID)
		}
		return
	}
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

	// Cap reached: stop reminding and retain the session as sick. No abort is
	// sent — the agent's task keeps running; sick stops Center's reminder
	// lifecycle, drops the node out of the parent's subsession_working
	// reconciliation (a sick node is not a live child), and the node is
	// evicted by the stop-grace window like before. The frontend labels this
	// state "remind exhausted". The sick write itself is the canvas's
	// reminder_sick branch (entry-1 route).
	q.dispatch(sessionID, "reminder_sick")
	if q.decisions != nil {
		q.decisions.AppendDecision("", sessionID, "remind_maxed", "limit reached")
	}
}

func (q *Queue) remindAction(count int) string {
	if count >= q.limit {
		return activitylog.ActionSendRemindingMax
	}
	return activitylog.ActionSendReminding
}

// dispatchRemind dispatches through the sender; a forced dispatch (manual
// re-trigger from the session UI) prefers the sender's SendRemindForce
// upgrade so the frame bypasses the eye-side duplicate-guard window.
func (q *Queue) dispatchRemind(ctx context.Context, sessionID, text string, suppressUntil int64, forced bool) error {
	if forced {
		if fs, ok := q.sender.(forceRemindSender); ok {
			return fs.SendRemindForce(ctx, sessionID, text, suppressUntil)
		}
	}
	return q.sender.SendRemind(ctx, sessionID, text, suppressUntil)
}

func (q *Queue) recordActivity(sessionID, action, result, detail string) {
	if q.activity == nil {
		return
	}
	node, _ := q.sheet.Find(sessionID)
	q.activity.Record(activitylog.Record{SessionID: sessionID, Origin: activitylog.OriginCenter, Action: action, Result: result, Detail: detail, Snapshot: activitylog.SnapshotFromNode(node, q.limit)})
}

// recordFailure records a failed send and arms the 10-second retry window.
// It returns true when the failure is terminal: the attempt count reached
// the threshold and the session was put into the failed-in-reminding state,
// so no further retry should be scheduled. Rate-limited (429) failures are
// transient gateway throttles: they back off for 60s but never count toward
// the threshold or the terminal transition.
func (q *Queue) recordFailure(sessionID string, it queueItem, sendErr error) bool {
	rateLimited := sendErr != nil && strings.Contains(sendErr.Error(), "RATE_LIMITED")
	q.mu.Lock()
	retry := q.retries[sessionID]
	failures := retry.failures
	delay := reminderRetryDelay
	if rateLimited {
		delay = reminderRateLimitedDelay
	} else {
		failures++
		retry.failures = failures
	}
	retry.retryAt = q.now().Add(delay)
	retry.item = it
	q.retries[sessionID] = retry
	threshold := q.failSickCount
	if threshold <= 0 {
		threshold = defaultFailSickCount
	}
	q.mu.Unlock()

	if !rateLimited && failures >= threshold {
		q.markRemindFailedAfterSendFailures(sessionID, failures, sendErr)
		return true
	}
	return false
}

// scheduleSendRetry re-enqueues the session once its 10-second retry window
// elapses, so the next attempt fires on time instead of waiting for the
// poller's next 30-second cycle. It is a self-retry of the queue: the requeue
// honours the same pending/retryAt gates as Enqueue. Only called for
// non-terminal failures; the terminal transition clears the retry entry,
// which makes a later timer fire a no-op.
func (q *Queue) scheduleSendRetry(ctx context.Context, sessionID string) {
	q.mu.Lock()
	retry, ok := q.retries[sessionID]
	q.mu.Unlock()
	if !ok {
		return
	}
	wait := time.Until(retry.retryAt)
	if wait < 0 {
		wait = 0
	}
	timer := time.NewTimer(wait)
	go func() {
		defer timer.Stop()
		select {
		case <-ctx.Done():
		case <-timer.C:
			q.requeueIfDue(sessionID)
		}
	}()
}

// requeueIfDue re-adds a session to the queue once its retry window has
// elapsed, unless it is already pending or the retry was superseded (a later
// delivery cleared the entry). The requeued payload is the original enqueue
// snapshot carried by the retry state, so the retry never re-reads the sheet.
// Shares the Enqueue gates so a still-due session can never be queued twice
// by the timer and the poller racing.
func (q *Queue) requeueIfDue(sessionID string) {
	q.mu.Lock()
	retry, ok := q.retries[sessionID]
	if !ok || q.pending[sessionID] || q.now().Before(retry.retryAt) {
		q.mu.Unlock()
		return
	}
	q.pending[sessionID] = true
	q.items = append(q.items, retry.item)
	q.mu.Unlock()
	q.signal()
}

// markRemindFailedAfterSendFailures puts a session into the
// failed-in-reminding state once its reminder sends have failed enough
// consecutive times (spaced 10 seconds apart). The state is a stopped
// substate: it stops the reminder loop, is not a live child for the parent's
// frozen clock, and leaves the sheet after the stop grace period like any
// stopped session — the label is what differs. The last error is recorded
// with the transition so the debug console shows why the session could not
// be reminded.
func (q *Queue) markRemindFailedAfterSendFailures(sessionID string, failures int, lastErr error) {
	// The state write is the canvas's remind_failed branch (entry-1 route);
	// the queue only decides that the threshold was hit.
	q.dispatch(sessionID, "remind_failed")
	q.clearFailure(sessionID)
	detail := fmt.Sprintf("send failed %d times in a row: %v", failures, lastErr)
	if q.decisions != nil {
		q.decisions.AppendDecision("", sessionID, debuglog.DecisionRemindFailed, detail)
	}
	q.logf("reminder: %s: marked failed-in-reminding after %d consecutive send failures: %v", sessionID, failures, lastErr)
}

func (q *Queue) clearFailure(sessionID string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	delete(q.retries, sessionID)
}

// ReminderText renders the reminder body from tpl. Each placeholder is
// substituted independently. The canonical names follow the session-activity
// vocabulary: %quietSeconds (the quiet duration that triggered this reminder,
// in seconds, a sheet field), %reminderedCount (the ordinal of this reminder:
// the sheet's sent count + 1, so the first reminder reads 1) and
// %reminderLimit (per-session cap, the activity-log "reminderLimit" value).
// The legacy names %min (the same duration in minutes, min 1), %cnt and %max
// stay supported as aliases so templates saved before the rename keep
// working. A tpl with none of these is preserved verbatim. An empty tpl uses
// the canonical wording. Exposed for tests and so other surfaces can reuse
// the rendering.
func ReminderText(tpl string, quietSec, remindedCount, limit int) string {
	minutes := quietSec / 60
	if minutes < 1 {
		minutes = 1
	}
	if tpl == "" {
		tpl = config.EmbeddedReminderText()
	}
	// 显示口径：sheet 存的 ReminderedCount 是「已发次数」（存储语义不变），
	// 文案里给的是「这是第几条」——渲染时 +1，首条提醒读 1/N。
	ordinal := strconv.Itoa(remindedCount + 1)
	rendered := tpl
	rendered = strings.ReplaceAll(rendered, "%quietSeconds", strconv.Itoa(quietSec))
	rendered = strings.ReplaceAll(rendered, "%reminderedCount", ordinal)
	rendered = strings.ReplaceAll(rendered, "%reminderLimit", strconv.Itoa(limit))
	rendered = strings.ReplaceAll(rendered, "%min", strconv.Itoa(minutes))
	rendered = strings.ReplaceAll(rendered, "%cnt", ordinal)
	rendered = strings.ReplaceAll(rendered, "%max", strconv.Itoa(limit))
	return rendered
}
