// Package poller runs the periodic existence-check loop for the Session
// Activity Sheet. On every tick it queries the Bridge for each known session,
// records the result on the sheet, prunes sessions that have failed too many
// times in a row, advances lastActivityAgo, and hands leaf nodes that have
// gone quiet to the reminder queue.
package poller

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/activitylog"
	"github.com/woohahahaaa/wogo/central/internal/protocol"
	"github.com/woohahahaaa/wogo/central/internal/sheet"
)

// PollerCfg holds the runtime knobs the polling loop reads.
type PollerCfg struct {
	// PollIntervalSec is the wall-clock seconds between two cycles.
	PollIntervalSec int
	// ReminderLimit is the maximum number of reminders per session before abort.
	ReminderLimit int
	// PauseGraceMin is how long a paused or missing (not_found/archived)
	// session stays on the sheet before eviction, unless new activity or a
	// successful poll revives it. Stored as minutes; compared against
	// deadlines tracked in seconds.
	PauseGraceMin int
	// Concurrency is the number of session queries one batch fires at once.
	// Batches are paced by BatchIntervalMs, so this is a batch size, not a
	// hard cap on in-flight requests.
	Concurrency int
	// BatchIntervalMs is the wall-clock pause before launching the next batch
	// once the current batch reached Concurrency, regardless of whether the
	// earlier requests have completed.
	BatchIntervalMs int
	// RequestTimeoutSec bounds each bridge request.
	RequestTimeoutSec  int
	InactivityErrorSec int
}

// SheetAPI is the narrow view the Poller needs on the activity sheet.
// Defined here so the sheet package does not have to import poller.
type SheetAPI interface {
	// Snapshot returns the top-level nodes of the sheet tree.
	Snapshot() []*sheet.Node
	// All returns every node in the sheet (any depth) for bulk operations.
	All() []*sheet.Node
	// Find looks up a node by its session ID.
	Find(id string) (*sheet.Node, bool)
	// UpsertActive ensures a node exists and marks it active just now.
	UpsertActive(id string, ancestors []string, now int64) *sheet.Node
	// MarkPollResult records the outcome of the most recent poll for a node.
	// ok=true clears the failure counter; ok=false increments it and stores status.
	MarkPollResult(id, status string, ok bool)
	// MarkArchived marks a node whose bridge reports it as archived.
	MarkArchived(id string)
	MarkInactivityError(id string)
	// UpdateSessionName overwrites the dynamic name on a node.
	UpdateSessionName(id, name string)
	// UpdateSessionModel overwrites the model on a node.
	UpdateSessionModel(id, model string)
	// Remove deletes a node and its residual subtree.
	Remove(id string)
	// RecomputeFrozen walks the tree and marks parents waiting on live children.
	// RecomputeFrozen walks the tree and marks every parent that still has a
	// running child as Frozen. The poller runs this once per cycle before
	// advancing lastActivityAgo so frozen parents are skipped.
	RecomputeFrozen()
}

// BridgeAPI is the narrow view the Poller needs on the connected bridge.
type BridgeAPI interface {
	// IsConnected reports whether at least one bridge is currently registered.
	// When false the Poller skips the cycle to avoid mass-pruning the sheet
	// during the design-mandated 1h bridge outage grace period.
	IsConnected() bool
	// RequestSessionList asks the bridge for every session it knows about.
	RequestSessionList(ctx context.Context) ([]protocol.OCSession, error)
	// RequestSessionGet asks the bridge for a single session by ID. The agent
	// names which software owns the session (e.g. "opencode" vs "openclaw") so
	// the request is routed to that agent's bridge, not a fixed default.
	RequestSessionGet(ctx context.Context, agent, id string) (*protocol.OCSession, error)
	// RequestStatus asks the bridge for the busy/idle map of all sessions.
	RequestStatus(ctx context.Context) (*protocol.OCStatus, error)
}

// OverridesAPI is the narrow view the Poller needs on the user threshold table.
// Currently reserved: the event path applies overrides on upsert, so the Poller
// only re-checks them for self-heal on each cycle.
type OverridesAPI interface {
	// Lookup returns the user-defined quietSeconds for a sessionID, if any.
	Lookup(sessionID string) (quietSeconds int, found bool)
}

// Enqueuer is the narrow view the Poller needs on the reminder queue.
type Enqueuer interface {
	// Enqueue hands a node off to the reminder dispatcher.
	Enqueue(node *sheet.Node)
	// Notify wakes the dispatcher (used after batched updates).
	Notify()
}

// Logger is the structured-logging callback the Poller uses for all output.
// Pass nil to silence the poller.
type Logger func(format string, args ...interface{})

// DecisionRecorder is the optional hook that records each system decision into
// the file-backed runtime log. agent is the caller label (e.g. "opencode"),
// sessionID may be empty for global decisions. Implemented by the runtime.Store.
type DecisionRecorder interface {
	Add(agent, sessionID, kind, text string)
}

// Poller drives the periodic existence-check loop. Construct with New, then
// call Run in a dedicated goroutine; it returns when ctx is cancelled.
type Poller struct {
	sheet     SheetAPI
	bridge    BridgeAPI
	overrides OverridesAPI
	enqueuer  Enqueuer
	cfg       PollerCfg
	logf      Logger
	decisions DecisionRecorder
	activity  activitylog.Recorder
}

// New builds a Poller with the given dependencies. logf may be nil.
func New(s SheetAPI, b BridgeAPI, cfg PollerCfg, ov OverridesAPI, eq Enqueuer, logf Logger) *Poller {
	if logf == nil {
		logf = func(string, ...interface{}) {}
	}
	if cfg.Concurrency <= 0 {
		cfg.Concurrency = 4
	}
	if cfg.BatchIntervalMs <= 0 {
		cfg.BatchIntervalMs = 500
	}
	if cfg.PollIntervalSec <= 0 {
		cfg.PollIntervalSec = 30
	}
	if cfg.RequestTimeoutSec <= 0 {
		cfg.RequestTimeoutSec = 10
	}
	if cfg.PauseGraceMin <= 0 {
		cfg.PauseGraceMin = 5
	}
	if cfg.InactivityErrorSec <= 0 {
		cfg.InactivityErrorSec = cfg.PollIntervalSec
	}
	return &Poller{
		sheet:     s,
		bridge:    b,
		overrides: ov,
		enqueuer:  eq,
		cfg:       cfg,
		logf:      logf,
	}
}

// SetDecisionRecorder installs the optional runtime-log hook. Nil-safe: the
// poller runs identically without one.
func (p *Poller) SetDecisionRecorder(d DecisionRecorder) {
	p.decisions = d
}

func (p *Poller) SetActivityRecorder(recorder activitylog.Recorder) {
	p.activity = recorder
}

// Run blocks until ctx is cancelled, driving a poll cycle every PollIntervalSec.
// The first cycle runs immediately; subsequent cycles are wall-clock spaced.
func (p *Poller) Run(ctx context.Context) {
	interval := time.Duration(p.cfg.PollIntervalSec) * time.Second

	// Run one cycle up front so freshly started Central catches up immediately.
	p.pollOnce(ctx)

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			p.pollOnce(ctx)
		}
	}
}

// pollOnce runs a single poll cycle. It is safe to call from a single goroutine
// only; Run is the canonical caller.
func (p *Poller) pollOnce(ctx context.Context) {
	// Skip when no bridge is connected so we do not mass-prune the sheet
	// during the design-mandated 1h bridge outage grace period.
	if !p.bridge.IsConnected() {
		return
	}

	beforeStates := statesByID(p.sheet.Snapshot())
	p.sheet.RecomputeFrozen()
	snapshot := p.sheet.Snapshot()
	p.recordSubsessionTransitions(beforeStates, snapshot)
	if len(snapshot) == 0 {
		return
	}

	// 1) Collect every session ID via DFS so we can issue parallel polls.
	allIDs := collectIDs(snapshot)
	if len(allIDs) == 0 {
		return
	}

	// Build an id -> agent map so decisions can be attributed to the right
	// agent in the runtime log.
	agentByID := make(map[string]string, len(allIDs))
	for _, id := range allIDs {
		if n, ok := p.sheet.Find(id); ok {
			agentByID[id] = n.Agent
		}
	}

	// 2) Dispatch polls in fixed-size batches paced by wall clock: each batch
	// fires cfg.Concurrency requests at once, and once a batch is full the
	// next one waits cfg.BatchIntervalMs before launching — without waiting
	// for the earlier requests to complete. Throughput stays deterministic
	// even when the agent answers slowly, at the cost of allowing in-flight
	// requests to exceed the per-batch size.
	type result struct {
		id      string
		session *protocol.OCSession
		err     error
	}
	results := make(chan result, len(allIDs))
	var wg sync.WaitGroup
	batchSize := p.cfg.Concurrency
	if batchSize < 1 {
		batchSize = 1
	}

batchLoop:
	for start := 0; start < len(allIDs); start += batchSize {
		end := start + batchSize
		if end > len(allIDs) {
			end = len(allIDs)
		}
		wg.Add(end - start)
		for _, id := range allIDs[start:end] {
			id := id
			go func() {
				defer wg.Done()
				reqCtx, cancel := context.WithTimeout(ctx, time.Duration(p.cfg.RequestTimeoutSec)*time.Second)
				defer cancel()
				sess, err := p.bridge.RequestSessionGet(reqCtx, agentByID[id], id)
				results <- result{id: id, session: sess, err: err}
			}()
		}
		// Pace the next batch; the last batch has nothing after it.
		if end < len(allIDs) {
			select {
			case <-time.After(time.Duration(p.cfg.BatchIntervalMs) * time.Millisecond):
			case <-ctx.Done():
				break batchLoop
			}
		}
	}

	wg.Wait()
	close(results)

	// 3) Record poll outcomes on the sheet.
	for r := range results {
		if r.err != nil {
			result := activitylog.ResultFailure
			if errors.Is(r.err, context.DeadlineExceeded) {
				result = activitylog.ResultTimeout
			}
			p.recordActivity(r.id, activitylog.ActionQueryStatus, result, r.err.Error())
			if p.decisions != nil {
				p.decisions.Add(agentByID[r.id], r.id, "poll_error", r.err.Error())
			}
			p.logf("poller: %s: %v", r.id, r.err)
			continue
		}
		if r.session == nil {
			p.sheet.MarkPollResult(r.id, "not_found", false)
			p.recordActivity(r.id, activitylog.ActionQueryStatus, activitylog.ResultNotFound, "not found")
			if p.decisions != nil {
				p.decisions.Add(agentByID[r.id], r.id, "poll", "not_found")
			}
			continue
		}
		p.sheet.MarkPollResult(r.id, "ok", true)
		p.recordActivity(r.id, activitylog.ActionQueryStatus, activitylog.ResultSuccess, "")
		if p.decisions != nil {
			p.decisions.Add(agentByID[r.id], r.id, "poll", "ok")
		}
		if r.session.Archived != nil && *r.session.Archived > 0 {
			p.sheet.MarkArchived(r.id)
			if p.decisions != nil {
				p.decisions.Add(agentByID[r.id], r.id, "poll", "archived")
			}
		}
		if r.session.Title != "" {
			p.sheet.UpdateSessionName(r.id, r.session.Title)
		}
		if r.session.Model != "" {
			p.sheet.UpdateSessionModel(r.id, r.session.Model)
		}
	}

	// 4) Advance lastActivityAgo, self-heal overrides, and enqueue reminders.
	//    Eviction is not a separate step: paused/missing sessions are handled
	//    in walkAndEnqueue, which removes them once the grace period elapses.
	//    Parents with a still-running child are frozen: their clock is
	//    suspended so they do not accumulate quiet time or receive reminders
	//    until their children settle.
	snap := p.sheet.Snapshot()
	for _, root := range snap {
		p.WalkAndEnqueue(root)
	}
	p.enqueuer.Notify()
}

// WalkAndEnqueue performs a depth-first walk: children first, then the node.
// At each node it advances lastActivityAgo, self-heals the override, and if
// the node qualifies as a quiet leaf, hands it to the reminder queue. Paused
// and missing (not_found/archived) nodes are never reminded; they are evicted
// once the grace period has elapsed, unless activity or a successful poll
// revived them (which clears PausedAt/MissingAt). Nodes marked Frozen by
// RecomputeFrozen — parents that are still waiting on a running child — are
// left untouched: their children are processed normally below this call, so
// the only effect is that the parent's idle clock is paused.
//
// Exported so callers (e.g. tests) can walk a snapshot clone they already
// hold and observe the walker's in-place mutations directly. The poller
// itself uses this after Snapshot() for the same reason.
func (p *Poller) WalkAndEnqueue(n *sheet.Node) {
	if n == nil {
		return
	}
	for _, child := range n.Children {
		p.WalkAndEnqueue(child)
	}
	if n.State == sheet.StateError || n.State == sheet.StateDeleted || n.State == sheet.StateSubsessionRunning || n.State == sheet.StateArchived {
		return
	}

	deadline := n.PausedAt
	if n.SickAt > deadline {
		deadline = n.SickAt
	}
	if n.MissingAt > deadline {
		deadline = n.MissingAt
	}
	if deadline > 0 {
		if time.Now().Unix()-deadline >= int64(p.cfg.PauseGraceMin)*60 {
			p.recordActivityWithSnapshot(n.SessionID, activitylog.ActionTimeoutNoActivity, activitylog.ResultNone, "grace elapsed", activitylog.Snapshot{State: sheet.StateDeleted})
			p.sheet.Remove(n.SessionID)
			if clearer, ok := p.activity.(interface{ Clear(string) }); ok {
				clearer.Clear(n.SessionID)
			}
			if p.decisions != nil {
				p.decisions.Add(n.Agent, n.SessionID, "evict", "grace elapsed")
			}
		}
		return
	}

	if n.Frozen {
		return
	}

	// Self-heal: if the user has updated an override since this node was last
	// refreshed, adopt the new threshold. Cheap because the override table is
	// in memory and small.
	if p.overrides != nil {
		if q, ok := p.overrides.Lookup(n.SessionID); ok && q != n.QuietSeconds {
			n.QuietSeconds = q
		}
	}

	if n.State == sheet.StateRunning && p.cfg.InactivityErrorSec > 0 && n.LastActivityAgo >= p.cfg.InactivityErrorSec {
		p.sheet.MarkInactivityError(n.SessionID)
		p.recordActivity(n.SessionID, activitylog.ActionTimeoutNoActivity, activitylog.ResultNone, "")
		return
	}

	// Reminder gate from the design: quiet AND not yet capped AND leaf.
	if n.LastActivityAgo >= n.QuietSeconds &&
		n.ReminderedCount < p.cfg.ReminderLimit &&
		!hasLiveChildren(n.Children) {
		p.enqueuer.Enqueue(n)
		if p.decisions != nil {
			p.decisions.Add(n.Agent, n.SessionID, "enqueue",
				fmt.Sprintf("quiet %ds>=%ds count=%d limit=%d", n.LastActivityAgo, n.QuietSeconds, n.ReminderedCount, p.cfg.ReminderLimit))
		}
	}
}

func statesByID(roots []*sheet.Node) map[string]string {
	states := make(map[string]string)
	var walk func(*sheet.Node)
	walk = func(node *sheet.Node) {
		if node == nil {
			return
		}
		states[node.SessionID] = node.State
		for _, child := range node.Children {
			walk(child)
		}
	}
	for _, root := range roots {
		walk(root)
	}
	return states
}

func (p *Poller) recordSubsessionTransitions(before map[string]string, after []*sheet.Node) {
	for sessionID, state := range statesByID(after) {
		switch {
		case state == sheet.StateSubsessionRunning && before[sessionID] != sheet.StateSubsessionRunning:
			p.recordActivity(sessionID, activitylog.ActionSubsessionRunning, activitylog.ResultNone, "")
		case state == sheet.StateRunning && before[sessionID] == sheet.StateSubsessionRunning:
			p.recordActivity(sessionID, activitylog.ActionSubsessionFinished, activitylog.ResultNone, "")
		}
	}
}

func (p *Poller) recordActivity(sessionID, action, result, detail string) {
	if p.activity == nil {
		return
	}
	node, _ := p.sheet.Find(sessionID)
	p.recordActivityWithSnapshot(sessionID, action, result, detail, activitylog.SnapshotFromNode(node, p.cfg.ReminderLimit))
}

func (p *Poller) recordActivityWithSnapshot(sessionID, action, result, detail string, snapshot activitylog.Snapshot) {
	if p.activity == nil {
		return
	}
	p.activity.Record(activitylog.Record{SessionID: sessionID, Origin: activitylog.OriginCentral, Action: action, Result: result, Detail: detail, Snapshot: snapshot})
}

func hasLiveChildren(children []*sheet.Node) bool {
	for _, child := range children {
		if child != nil && (child.State == sheet.StateRunning || (child.State == "" && child.PausedAt == 0 && child.SickAt == 0 && child.MissingAt == 0)) {
			return true
		}
	}
	return false
}

func collectRunningIDs(roots []*sheet.Node) []string {
	var out []string
	var walk func(*sheet.Node)
	walk = func(n *sheet.Node) {
		if n == nil {
			return
		}
		if n.State == sheet.StateRunning {
			out = append(out, n.SessionID)
		}
		for _, child := range n.Children {
			walk(child)
		}
	}
	for _, root := range roots {
		walk(root)
	}
	return out
}

// collectIDs walks the tree depth-first and returns every node's session ID.
func collectIDs(roots []*sheet.Node) []string {
	var out []string
	var walk func(n *sheet.Node)
	walk = func(n *sheet.Node) {
		if n == nil {
			return
		}
		out = append(out, n.SessionID)
		for _, c := range n.Children {
			walk(c)
		}
	}
	for _, r := range roots {
		walk(r)
	}
	return out
}
