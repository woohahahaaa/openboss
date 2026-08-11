// Package reminder implements the FIFO reminder queue that the Poller feeds.
// The queue serialises dispatch through a semaphore of two so at most two
// reminders are in flight at any time, across all bridges and trees.
package reminder

import (
	"context"
	"fmt"
	"sync"
	"time"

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

// Queue is a thread-safe FIFO of session IDs awaiting reminder dispatch.
type Queue struct {
	sender Sender
	sheet  SheetAPI
	limit  int
	logf   Logger

	mu     sync.Mutex
	items  []string
	wakeCh chan struct{}
}

// New constructs a Queue. limit is the per-session cap; pass <=0 to use 10.
func New(sender Sender, sh SheetAPI, limit int, logf Logger) *Queue {
	if logf == nil {
		logf = func(string, ...interface{}) {}
	}
	if limit <= 0 {
		limit = 10
	}
	return &Queue{
		sender: sender,
		sheet:  sh,
		limit:  limit,
		logf:   logf,
		wakeCh: make(chan struct{}, 1),
	}
}

// Enqueue adds a node to the queue. The node is read at dispatch time, not
// now, so a stale snapshot is fine; nil nodes are ignored.
func (q *Queue) Enqueue(n *sheet.Node) {
	if n == nil {
		return
	}
	q.mu.Lock()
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

// process handles one reminder: send → increment → maybe abort & remove.
func (q *Queue) process(ctx context.Context, sessionID string) {
	node, ok := q.sheet.Find(sessionID)
	if !ok {
		// Node was removed between enqueue and dispatch (paused, aborted, pruned).
		return
	}

	// The "this is the Nth reminder" text references the count we are about
	// to record, so the Nth reminder says "N/limit" not "(N-1)/limit".
	text := ReminderText(node.QuietSeconds, node.ReminderedCount+1, q.limit)

	sendCtx, sendCancel := context.WithTimeout(ctx, 10*time.Second)
	if err := q.sender.SendRemind(sendCtx, sessionID, text); err != nil {
		sendCancel()
		q.logf("reminder: %s: send failed: %v", sessionID, err)
		return
	}
	sendCancel()

	newCount := q.sheet.IncReminderedCount(sessionID)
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

// ReminderText renders the canonical WOGO reminder body. Exposed for tests
// and so other surfaces (e.g. /wogo tool) can reuse the same wording.
func ReminderText(quietSec, remindedCount, limit int) string {
	minutes := quietSec / 60
	if minutes < 1 {
		minutes = 1
	}
	return fmt.Sprintf(`[WOGO]
当前任务已安静 %d 分钟。

请先判断状态并执行对应动作：
- 已完成：调用 wogo_pause；
- 等待用户抉择 / 确认：调用 wogo_pause；
- 还在做：继续推进。

规则提醒：从今往后，在后续所有任务中，只要你判断满足条件
（任务完成或等待用户抉择），就主动调用 wogo_pause，
不必等 WOGO 提醒。

这是第 %d/%d 次提醒。`, minutes, remindedCount, limit)
}
