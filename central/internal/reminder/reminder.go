// Package reminder implements the FIFO reminder queue that the Poller feeds.
// The queue serialises dispatch through a semaphore of two so at most two
// reminders are in flight at any time, across all bridges and trees.
package reminder

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/config"
	"github.com/woohahahaaa/wogo/central/internal/sheet"
)

// maxConcurrent caps the in-flight reminder sends.
const maxConcurrent = 2

// Sender is the narrow view the Queue needs on the bridge connection.
type Sender interface {
	// SendRemind dispatches a remind frame to the bridge for the session.
	SendRemind(ctx context.Context, sessionID, text string) error
	// SendAbort dispatches an abort frame to the bridge for the session.
	SendAbort(ctx context.Context, sessionID string) error
}

// SheetAPI is the narrow view the Queue needs on the activity sheet.
type SheetAPI interface {
	// Find re-fetches a node by ID; lets the queue see fresh state at dispatch time.
	Find(id string) (*sheet.Node, bool)
	// IncReminderedCount atomically increments the reminded count and returns the new value.
	IncReminderedCount(id string) int
	// Remove deletes a node and its residual subtree (used after abort).
	Remove(id string)
}

// Logger is the structured-logging callback the Queue uses.
type Logger func(format string, args ...interface{})

// Queue is a thread-safe FIFO of session IDs awaiting reminder dispatch. Each
// session ID is enqueued at most once: a pending set deduplicates Enqueue calls
// so a quiet session that qualifies on every poll cycle cannot stack up
// duplicate reminders in the queue.
type Queue struct {
	sender Sender
	sheet  SheetAPI
	limit  int
	tpl    string
	logf   Logger

	mu      sync.Mutex
	items   []string
	pending map[string]bool
	wakeCh  chan struct{}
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
		sender:  sender,
		sheet:   sh,
		limit:   limit,
		tpl:     tpl,
		logf:    logf,
		pending: make(map[string]bool),
		wakeCh:  make(chan struct{}, 1),
	}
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

// process handles one reminder: increment → send → maybe abort & remove.
// The pending entry is released when the item finishes so the session can
// be enqueued again on a later poll cycle.
func (q *Queue) process(ctx context.Context, sessionID string) {
	defer func() {
		q.mu.Lock()
		delete(q.pending, sessionID)
		q.mu.Unlock()
	}()
	node, ok := q.sheet.Find(sessionID)
	if !ok {
		// Node was removed between enqueue and dispatch (paused, aborted, pruned).
		return
	}
	if node.PausedAt > 0 {
		// Paused sessions are exempt from reminders; the poller evicts them.
		return
	}

	// Increment first so concurrent dispatches get unique counts; a count
	// past the cap means another dispatch already covered this session.
	newCount := q.sheet.IncReminderedCount(sessionID)
	if newCount > q.limit {
		return
	}

	text := ReminderText(q.tpl, node.QuietSeconds, newCount, q.limit, "none")

	sendCtx, sendCancel := context.WithTimeout(ctx, 10*time.Second)
	if err := q.sender.SendRemind(sendCtx, sessionID, text); err != nil {
		sendCancel()
		q.logf("reminder: %s: send failed: %v", sessionID, err)
		return
	}
	sendCancel()

	if newCount < q.limit {
		return
	}

	// Cap reached: send abort and drop the (sub)tree.
	abCtx, abCancel := context.WithTimeout(ctx, 10*time.Second)
	if err := q.sender.SendAbort(abCtx, sessionID); err != nil {
		q.logf("reminder: %s: abort failed: %v", sessionID, err)
	}
	abCancel()
	q.sheet.Remove(sessionID)
}

// ReminderText renders the reminder body from tpl. A tpl with no format
// placeholders is passed through verbatim. Otherwise placeholders are
// substituted in order: %d for minutes / reminded count / limit and %s for the
// human-readable aborted-sessions list. An empty tpl uses the canonical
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
	if !strings.Contains(tpl, "%") {
		return tpl
	}
	// %s only: pass the aborted list straight through.
	if !strings.Contains(tpl, "%d") && strings.Contains(tpl, "%s") {
		return fmt.Sprintf(tpl, aborted)
	}
	// %d-only (no %s): substitute three ints.
	if !strings.Contains(tpl, "%s") {
		return fmt.Sprintf(tpl, minutes, remindedCount, limit)
	}
	// Both %d and %s: substitute three ints then the aborted list.
	return fmt.Sprintf(tpl, minutes, remindedCount, limit, aborted)
}
