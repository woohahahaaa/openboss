// Package poller runs the periodic existence-check loop for the Session
// Activity Sheet. On every tick it queries the Eye for each known session,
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

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// PollerCfg holds the runtime knobs the polling loop reads.
type PollerCfg struct {
	Agent    string
	Location string
	PID      int
	// PollIntervalSec is the wall-clock seconds between two cycles.
	PollIntervalSec int
	// ReminderLimit is the maximum number of reminders per session before abort.
	ReminderLimit int
	// StopGraceMin is how long a stopped or missing (not_found/archived)
	// session stays on the sheet before eviction, unless new activity or a
	// successful poll revives it. Stored as minutes; compared against
	// deadlines tracked in seconds.
	StopGraceMin int
	// RequestTimeoutSec bounds each eye request.
	RequestTimeoutSec int
	// MonitorEnabled, when non-nil, is the global monitoring gate (monitor
	// package): while it reports false the poller skips poll cycles and
	// reminder evaluation entirely. nil means monitoring is always on.
	MonitorEnabled func() bool
	// NowSec returns the current time in unix seconds. Defaults to time.Now when
	// nil; tests inject a fixed clock so not_found debounce is deterministic.
	NowSec func() int64
}

// SheetAPI is the narrow view the Poller needs on the activity sheet.
// Defined here so the sheet package does not have to import poller.
type SheetAPI interface {
	// Snapshot returns the top-level nodes of the sheet tree.
	Snapshot() []*sheet.Node
	// All returns every node in the sheet (any depth) for bulk operations.
	All() []*sheet.Node
	// SnapshotAll returns a lock-protected deep copy of every node; callers
	// must use it (not All) when reading fields the reminder goroutine mutates
	// under the sheet lock, to avoid a data race.
	SnapshotAll() []*sheet.Node
	// SnapshotNode returns a lock-protected deep copy of one node (nil when
	// absent), safe to hand to the evaluation path.
	SnapshotNode(id string) *sheet.Node
	// Find looks up a node by its session ID.
	Find(id string) (*sheet.Node, bool)
	// UpsertActive ensures a node exists and marks it active just now.
	UpsertActive(id string, ancestors []string, now int64) *sheet.Node
	// MarkPollResult records the outcome of the most recent poll for a node.
	// ok=true clears the failure counter; ok=false increments it.
	// nowSec is the unix-seconds timestamp of the poll (used to debounce the
	// not_found streak before marking a session deleted).
	MarkPollResult(id string, ok bool, nowSec int64)
	// MarkArchived marks a node whose eye reports it as archived.
	MarkArchived(id string)
	MarkInactivityError(id string)
	// Remove deletes a node and its residual subtree.
	Remove(id string)
	// RecomputeFrozen walks the tree and marks parents waiting on live children.
	// RecomputeFrozen walks the tree and marks every parent that still has a
	// working child as Frozen. The poller runs this once per cycle before
	// advancing lastActivityAgo so frozen parents are skipped.
	RecomputeFrozen()
	// RecomputeFrozenAttrs is RecomputeFrozen without the built-in State
	// promotion/demotion: the poller uses it once a canvas evaluator owns
	// state decisions.
	RecomputeFrozenAttrs()
	// UpdateProject stores the agent-reported project/workspace identity.
	UpdateProject(id, project string)
	// UpdateProjectName stores the agent-reported human-readable project name.
	UpdateProjectName(id, name string)
	// UpdateSessionName refreshes the displayed session name from a poll
	// result (the push path refreshes it from envelope sessionName already;
	// the poll makes the fetch-a-is-a-fetch contract true for it too).
	UpdateSessionName(id, name string)
	// UpdateSessionModel refreshes the session model from a poll result.
	UpdateSessionModel(id, model string)
	// UpdateHierarchy records the host-reported parent session ID and the
	// host's record-update time, used to rebuild the sheet tree and to
	// arbitrate parent/child conflicts.
	UpdateHierarchy(id, parentID string, updatedAt int64)
}

// EyeAPI is the narrow view the Poller needs on the connected eye.
type EyeAPI interface {
	// IsConnected reports whether at least one eye is currently registered.
	// When false the Poller skips the cycle to avoid mass-pruning the sheet
	// during the design-mandated 1h eye outage grace period.
	IsConnected() bool
	// RequestSessionGet asks the eye for a single session by ID. The agent
	// names which software owns the session (e.g. "opencode" vs "workbuddy") so
	// the request is routed to that agent's eye, not a fixed default.
	RequestSessionGet(ctx context.Context, agent, id string) (*protocol.OCSession, error)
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

// NowSec returns the current wall-clock time in unix seconds. Default to
// time.Now; tests inject a fixed clock via PollerCfg.NowSec. Tolerates an
// uninitialized field (hand-constructed Poller literals in tests).
func (p *Poller) NowSec() int64 {
	if p.nowSec != nil {
		return p.nowSec()
	}
	return time.Now().Unix()
}

// DecisionRecorder is the optional hook that records each system decision
// into the unified debug log. agent is the caller label (e.g. "opencode"),
// sessionID may be empty for global decisions. Implemented by the
// debuglog.Log.
type DecisionRecorder interface {
	AppendDecision(agent, sessionID, kind, text string)
}

// Poller drives the periodic existence-check loop. Construct with New, then
// call Run in a dedicated goroutine; it returns when ctx is cancelled.
//
// Besides the poll cycle, the Poller also runs a quiet-deadline timer: each
// working session has a next-reminder instant of max(LastValidAt,
// LastRemindedAt) + QuietSeconds, and the earliest such instant fires
// EvaluateSession immediately when it passes — so a session that reaches its
// quiet threshold is reminded on time, not on the next poll cycle. The queue's
// cooldown gate (LastRemindedAt + QuietSeconds) prevents deadline fires from
// fanning out into repeated reminders.
type Poller struct {
	sheet     SheetAPI
	eye       EyeAPI
	overrides OverridesAPI
	enqueuer  Enqueuer
	cfg       PollerCfg
	nowSec    func() int64
	logf      Logger
	decisions DecisionRecorder
	activity  activitylog.Recorder

	// canvasEval, when set, replaces evaluateNode's per-session decision
	// (reminder gate + grace eviction) with the node-canvas engine: entry-3
	// semantics executed as drawn. nil keeps the hardcoded decision.
	canvasEval func(sessionID string) error

	// pollResultEval, when set, runs the canvas entry-2 chain once per poll
	// cycle: the chain enumerates + filters + queries every session itself
	// (Session Sheet 读取·命中所有 / 查询 EYE nodes) and decides state through the
	// drawn topology, including the not_found re-check loop (延迟执行 + 循环).
	// The poller then skips its own query + outcome loop entirely, so no
	// session is queried twice.
	pollResultEval func() error

	// deadlineCh wakes the Run loop when the earliest quiet deadline passes.
	// dlMu guards dlTimer (reset from event goroutines racing the Run loop).
	dlMu       sync.Mutex
	deadlineCh chan struct{}
	dlTimer    *time.Timer
}

// SetCanvasEvaluator installs the canvas-driven per-session decision hook.
// The hook receives the session to evaluate; a non-nil error means the
// canvas could not decide and the hardcoded evaluation should run.
func (p *Poller) SetCanvasEvaluator(fn func(sessionID string) error) {
	p.canvasEval = fn
}

// SetPollResultEvaluator installs the canvas entry-2 (poll-result) hook. It is
// invoked once per poll cycle; the chain enumerates + filters + queries every
// session itself and decides state, replacing the poller's hardcoded loop.
func (p *Poller) SetPollResultEvaluator(fn func() error) {
	p.pollResultEval = fn
}

// New builds a Poller with the given dependencies. logf may be nil.
func New(s SheetAPI, b EyeAPI, cfg PollerCfg, ov OverridesAPI, eq Enqueuer, logf Logger) *Poller {
	if cfg.Agent == "" {
		cfg.Agent = "opencode"
	}
	if cfg.Location == "" {
		cfg.Location = "local"
	}
	if logf == nil {
		logf = func(string, ...interface{}) {}
	}
	if cfg.PollIntervalSec <= 0 {
		cfg.PollIntervalSec = 30
	}
	if cfg.RequestTimeoutSec <= 0 {
		cfg.RequestTimeoutSec = 10
	}
	if cfg.StopGraceMin <= 0 {
		cfg.StopGraceMin = 5
	}
	if cfg.NowSec == nil {
		cfg.NowSec = func() int64 { return time.Now().Unix() }
	}
	return &Poller{
		sheet:     s,
		eye:       b,
		overrides: ov,
		enqueuer:  eq,
		cfg:       cfg,
		nowSec:    cfg.NowSec,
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
// While the MonitorEnabled gate reports false, cycles and deadline fires are
// skipped (the sheet still updates from live events; only the poller-driven
// quiet evaluation and reminders stop).
func (p *Poller) Run(ctx context.Context) {
	interval := time.Duration(p.cfg.PollIntervalSec) * time.Second

	// Run one cycle up front so freshly started Center catches up immediately.
	if p.monitoring() {
		p.pollOnce(ctx)
	}

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if p.monitoring() {
				p.pollOnce(ctx)
			}
		case <-p.deadlineCh:
			if p.monitoring() {
				p.fireDeadlines(ctx)
			}
		}
	}
}

// monitoring reports whether the global monitoring gate is open. A nil gate
// (no switch wired) means monitoring is always on.
func (p *Poller) monitoring() bool {
	return p.cfg.MonitorEnabled == nil || p.cfg.MonitorEnabled()
}

// fireDeadlines evaluates every session whose quiet deadline has passed. The
// enqueue cooldown gate (LastRemindedAt + QuietSeconds) prevents deadline
// fires from fanning out into repeated reminders. Each EvaluateSession
// re-arms the next deadline (see refreshDeadline), so the loop continues.
func (p *Poller) fireDeadlines(ctx context.Context) {
	now := time.Now()
	for _, n := range p.sheet.SnapshotAll() {
		if n == nil || n.State != sheet.StateWorking || n.Frozen || n.LastValidAt <= 0 {
			continue
		}
		next := reminderAt(n)
		if !next.After(now) {
			p.EvaluateSession(n.SessionID) // enqueues when eligible
		}
	}
	p.refreshDeadline(time.Now())
}

// refreshDeadline recomputes the earliest quiet deadline across all working
// sessions and re-arms the timer. Called after every event-driven
// EvaluateSession and at the end of every poll cycle.
func (p *Poller) refreshDeadline(now time.Time) {
	var minNext time.Time
	for _, n := range p.sheet.SnapshotAll() {
		if n == nil || n.State != sheet.StateWorking || n.Frozen || n.LastValidAt <= 0 {
			continue
		}
		next := reminderAt(n)
		if minNext.IsZero() || next.Before(minNext) {
			minNext = next
		}
	}
	p.dlMu.Lock()
	if p.dlTimer != nil {
		p.dlTimer.Stop()
	}
	p.dlTimer = nil
	if !minNext.IsZero() {
		d := time.Until(minNext)
		if d <= 0 {
			// The quiet deadline has already passed while the session is
			// between enqueue and dispatch (send in flight, or backing off a
			// failed send). Re-arm with a bounded delay instead of 0: a
			// zero-delay AfterFunc would re-fire fireDeadlines immediately and
			// spin into a busy loop that re-evaluates the same overdue session
			// thousands of times per second. The queue's retry gate paces the
			// actual re-sends.
			d = time.Duration(p.cfg.PollIntervalSec) * time.Second / 2
		}
		p.dlTimer = time.AfterFunc(d, func() {
			select {
			case p.deadlineCh <- struct{}{}:
			default:
			}
		})
	}
	p.dlMu.Unlock()
}

// reminderAt returns the next reminder instant for the node: the later of
// LastValidAt and LastRemindedAt, plus QuietSeconds. Sessions that never
// reminded fall back on LastValidAt + QuietSeconds.
func reminderAt(n *sheet.Node) time.Time {
	base := n.LastValidAt
	if n.LastRemindedAt > base {
		base = n.LastRemindedAt
	}
	return time.Unix(base+int64(n.QuietSeconds), 0)
}

// pollOnceHardcoded is the legacy entry-2 path: query every session in
// parallel, record the outcome (hardcoded state machine), refresh metadata
// and log. It runs only while no poll-result evaluator is installed — i.e.
// before a canvas entry-2 chain exists — so the drawn topology always wins
// when present.
func (p *Poller) pollOnceHardcoded(ctx context.Context, snapshot []*sheet.Node) {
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

	// 2) Dispatch every poll in parallel and wait for all of them. The sheet
	// is small on a personal machine, so no batching or concurrency cap is
	// worth the complexity; each request is individually bounded by
	// RequestTimeoutSec, so a hung session cannot stall the cycle.
	type result struct {
		id      string
		session *protocol.OCSession
		err     error
	}
	results := make(chan result, len(allIDs))
	var wg sync.WaitGroup
	wg.Add(len(allIDs))
	for _, id := range allIDs {
		id := id
		go func() {
			defer wg.Done()
			reqCtx, cancel := context.WithTimeout(ctx, time.Duration(p.cfg.RequestTimeoutSec)*time.Second)
			defer cancel()
			sess, err := p.eye.RequestSessionGet(reqCtx, agentByID[id], id)
			results <- result{id: id, session: sess, err: err}
		}()
	}

	wg.Wait()
	close(results)

	// 3) Record poll outcomes on the sheet.
	for r := range results {
		if r.err != nil {
			result := activitylog.ResultFailure
			if errors.Is(r.err, context.DeadlineExceeded) {
				result = activitylog.ResultTimeout
				// A timed-out status query means the session is not actually
				// working: classify it as error. The next successful poll
				// restores working (MarkPollResult).
				p.sheet.MarkInactivityError(r.id)
			}
			p.recordActivity(r.id, activitylog.ActionQueryStatus, result, r.err.Error())
			if p.decisions != nil {
				p.decisions.AppendDecision(agentByID[r.id], r.id, "poll_error", r.err.Error())
			}
			p.logf("poller: %s: %v", r.id, r.err)
			continue
		}
		if r.session == nil {
			p.sheet.MarkPollResult(r.id, false, p.NowSec())
			p.recordActivity(r.id, activitylog.ActionQueryStatus, activitylog.ResultNotFound, "not found")
			if p.decisions != nil {
				p.decisions.AppendDecision(agentByID[r.id], r.id, "poll", "not_found")
			}
			continue
		}
		p.sheet.MarkPollResult(r.id, true, p.NowSec())
		p.recordActivity(r.id, activitylog.ActionQueryStatus, activitylog.ResultSuccess, "")
		if r.session.Title != "" {
			p.sheet.UpdateSessionName(r.id, r.session.Title)
		}
		if r.session.Model != "" {
			p.sheet.UpdateSessionModel(r.id, r.session.Model)
		}
		if r.session.Project != "" {
			p.sheet.UpdateProject(r.id, r.session.Project)
		}
		if r.session.ProjectName != "" {
			p.sheet.UpdateProjectName(r.id, r.session.ProjectName)
		}
		parentID := protocol.DirectParent(r.session.ParentSessionID, r.session.ParentID, nil)
		if parentID != "" || r.session.UpdatedAt > 0 {
			p.sheet.UpdateHierarchy(r.id, parentID, r.session.UpdatedAt)
		}
		if p.decisions != nil {
			p.decisions.AppendDecision(agentByID[r.id], r.id, "poll", "ok")
		}
		if r.session.Archived != nil && *r.session.Archived > 0 {
			p.sheet.MarkArchived(r.id)
			if p.decisions != nil {
				p.decisions.AppendDecision(agentByID[r.id], r.id, "poll", "archived")
			}
		}
	}
}

// pollOnce runs a single poll cycle. It is safe to call from a single goroutine
// only; Run is the canonical caller.
func (p *Poller) pollOnce(ctx context.Context) {
	// Skip when no eye is connected so we do not mass-prune the sheet
	// during the design-mandated 1h eye outage grace period.
	if !p.eye.IsConnected() {
		return
	}

	beforeStates := statesByID(p.sheet.Snapshot())
	if p.canvasEval != nil {
		// Canvas takeover: the drawn flow owns State (and StateColor), so the
		// built-in path must only recompute the derived Frozen flags, never
		// promote/demote State behind the canvas' back. Legacy (no evaluator)
		// keeps the full built-in reconciliation.
		p.sheet.RecomputeFrozenAttrs()
	} else {
		p.sheet.RecomputeFrozen()
	}
	snapshot := p.sheet.Snapshot()
	p.recordSubsessionTransitions(beforeStates, snapshot)
	if len(snapshot) == 0 {
		// Nothing to poll; make sure a stale quiet-deadline timer cannot fire
		// for sessions that have since been removed.
		p.refreshDeadline(time.Now())
		return
	}

	// Entry-2 canvas takeover: with a poll-result evaluator installed the chain
	// queries every session itself (查询 EYE) and decides state as drawn — the
	// poller must NOT also query, or each session is polled twice per cycle and
	// the hardcoded state machine would fight the canvas. Without an evaluator
	// the legacy query + outcome loop below runs unchanged.
	if p.pollResultEval != nil {
		_ = p.pollResultEval()
	} else {
		p.pollOnceHardcoded(ctx, snapshot)
	}

	// 4) Advance lastActivityAgo, self-heal overrides, and enqueue reminders.
	//    Eviction is not a separate step: stopped/missing sessions are handled
	//    in walkAndEnqueue, which removes them once the grace period elapses.
	//    Parents with a still-working child are frozen: their clock is
	//    suspended so they do not accumulate quiet time or receive reminders
	//    until their children settle.
	snap := p.sheet.Snapshot()
	for _, root := range snap {
		p.WalkAndEnqueue(root)
	}
	p.enqueuer.Notify()
	// Re-arm the quiet-deadline timer from the freshest sheet state so a
	// session that goes quiet between poll cycles is reminded on time
	// instead of only at the next 30s tick.
	p.refreshDeadline(time.Now())
}

// evaluateNode applies the walker's per-node decision to n: the reminder gate,
// override self-heal, and the grace-window eviction. It is shared by
// WalkAndEnqueue (whole-tree walk) and EvaluateSession (single-session,
// immediate re-evaluation after a Center state mutation) so the enqueue
// rule lives in exactly one place.
func (p *Poller) evaluateNode(n *sheet.Node) {
	if p.canvasEval != nil {
		// Canvas-first: entry-3 semantics executed as drawn; a nil error
		// means the canvas decided this node (hardcoded path skipped).
		if err := p.canvasEval(n.SessionID); err == nil {
			return
		}
	}
	if n.State == sheet.StateSubsessionWorking {
		return
	}
	// Terminal outcomes (error, deleted, archived, parent_archived) stay
	// visible for the grace window so the user can see what happened, then
	// leave the sheet: a stale history of timed-out, removed or archived
	// sessions must not linger forever. LastValidAt is the last confirmed
	// activity, which stops advancing once the session errors out or drops
	// out of the reconciled set.
	if n.State == sheet.StateError || n.State == sheet.StateDeleted || n.State == sheet.StateArchived || n.State == sheet.StateParentArchived {
		if n.LastValidAt > 0 && time.Now().Unix()-n.LastValidAt >= int64(p.cfg.StopGraceMin)*60 {
			p.recordActivityWithSnapshot(n.SessionID, activitylog.ActionTimeoutNoActivity, activitylog.ResultNone, "grace elapsed", activitylog.Snapshot{State: sheet.StateDeleted})
			p.sheet.Remove(n.SessionID)
			if clearer, ok := p.activity.(interface{ Clear(string) }); ok {
				clearer.Clear(n.SessionID)
			}
			if p.decisions != nil {
				p.decisions.AppendDecision(n.Agent, n.SessionID, "evict", "grace elapsed")
			}
		}
		return
	}

	deadline := n.EndAt
	if deadline > 0 {
		if time.Now().Unix()-deadline >= int64(p.cfg.StopGraceMin)*60 {
			p.recordActivityWithSnapshot(n.SessionID, activitylog.ActionTimeoutNoActivity, activitylog.ResultNone, "grace elapsed", activitylog.Snapshot{State: sheet.StateDeleted})
			p.sheet.Remove(n.SessionID)
			if clearer, ok := p.activity.(interface{ Clear(string) }); ok {
				clearer.Clear(n.SessionID)
			}
			if p.decisions != nil {
				p.decisions.AppendDecision(n.Agent, n.SessionID, "evict", "grace elapsed")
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

	// 阈值未填（入表时不再给默认值，由入口3 画布链用常量节点填入）：
	// 跳过本轮判断，绝不向静默阈值还是空的会话发提醒。
	if n.QuietSeconds <= 0 {
		return
	}

	// Reminder gate from the design: quiet AND not yet capped AND leaf. Hitting
	// the quiet threshold starts the reminding episode — never an error state.
	// The "发现 Session 超时无动作" activity record is written by the reminder
	// queue when it dispatches the first reminder of an episode.
	quietAge := 0
	if n.LastValidAt > 0 {
		if d := p.NowSec() - n.LastValidAt; d > 0 {
			quietAge = int(d)
		}
	}
	if quietAge >= n.QuietSeconds &&
		n.ReminderedCount < p.cfg.ReminderLimit &&
		!hasLiveChildren(n.Children) &&
		(n.LastRemindedAt == 0 || time.Now().Unix()-n.LastRemindedAt >= int64(n.QuietSeconds)) {
		p.enqueuer.Enqueue(n)
		if p.decisions != nil {
			p.decisions.AppendDecision(n.Agent, n.SessionID, "enqueue",
				fmt.Sprintf("quiet %ds>=%ds count=%d limit=%d", quietAge, n.QuietSeconds, n.ReminderedCount, p.cfg.ReminderLimit))
		}
	}
}

// EvaluateSession immediately re-evaluates a single session for reminder
// eligibility, without waiting for the next poll cycle. Center calls this
// after an eye-originated state mutation (active, stop, /boss threshold,
// boss_stop) so a session that just became quiet wakes the existing reminder
// queue at once. The decision is the same one WalkAndEnqueue would make on
// the next poll, and the queue's pending set deduplicates across both paths,
// so an already-pending session is not enqueued twice. Sessions removed from
// the sheet are no-ops.
func (p *Poller) EvaluateSession(sessionID string) {
	// The event-driven evaluation path (called from activity/command/stop
	// handlers and the deadline timer) is part of the global monitoring
	// machinery: while monitoring is off, no quiet evaluation or reminder
	// enqueue happens.
	if !p.monitoring() {
		return
	}
	n := p.sheet.SnapshotNode(sessionID)
	if n == nil {
		return
	}
	p.evaluateNode(n)
	p.enqueuer.Notify()
	p.refreshDeadline(time.Now())
}

// WalkAndEnqueue performs a depth-first walk: children first, then the node.
// At each node it advances lastActivityAgo, self-heals the override, and if
// the node qualifies as a quiet leaf, hands it to the reminder queue. Stopped
// and missing (not_found/archived) nodes are never reminded; they are evicted
// once the grace period has elapsed, unless activity or a successful poll
// revived them (which cleared EndAt). Nodes marked Frozen by
// RecomputeFrozen — parents still waiting on a working child — are left
// untouched: their children are processed below this call, so the only effect is
// that the parent's idle clock is suspended.
//
// Exported so callers (e.g. tests) can walk a snapshot clone they
// already hold and observe the walker's in-place mutations directly. The poller
// itself uses this after Snapshot() for the same reason.
func (p *Poller) WalkAndEnqueue(n *sheet.Node) {
	if n == nil {
		return
	}
	for _, child := range n.Children {
		p.WalkAndEnqueue(child)
	}
	p.evaluateNode(n)
}

// statesByID maps every node in a flat snapshot to its state. The flat
// snapshot already contains every node exactly once, so no tree walk is
// needed.
func statesByID(nodes []*sheet.Node) map[string]string {
	states := make(map[string]string, len(nodes))
	for _, n := range nodes {
		if n != nil {
			states[n.SessionID] = n.State
		}
	}
	return states
}

func (p *Poller) recordSubsessionTransitions(before map[string]string, after []*sheet.Node) {
	for sessionID, state := range statesByID(after) {
		switch {
		case state == sheet.StateSubsessionWorking && before[sessionID] != sheet.StateSubsessionWorking:
			p.recordActivity(sessionID, activitylog.ActionSubsessionWorking, activitylog.ResultNone, "")
			p.recordSubsessionDecision(sessionID, "subsession_working")
		case state == sheet.StateWorking && before[sessionID] == sheet.StateSubsessionWorking:
			p.recordActivity(sessionID, activitylog.ActionSubsessionFinished, activitylog.ResultNone, "")
			p.recordSubsessionDecision(sessionID, "subsession_finished")
		}
	}
}

// recordSubsessionDecision writes the transition into the unified debug log
// so the session log view (a filtered debug-log read) keeps these rows even
// though no EYE frame produced them.
func (p *Poller) recordSubsessionDecision(sessionID, kind string) {
	if p.decisions == nil {
		return
	}
	agent := ""
	if n, ok := p.sheet.Find(sessionID); ok {
		agent = n.Agent
	}
	p.decisions.AppendDecision(agent, sessionID, kind, "")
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
	p.activity.Record(activitylog.Record{SessionID: sessionID, Origin: activitylog.OriginCenter, Action: action, Result: result, Detail: detail, Snapshot: snapshot})
}

func hasLiveChildren(children []*sheet.Node) bool {
	for _, child := range children {
		if child != nil && (child.State == sheet.StateWorking || (child.State == "" && child.EndAt == 0)) {
			return true
		}
	}
	return false
}

func collectWorkingIDs(roots []*sheet.Node) []string {
	var out []string
	var walk func(*sheet.Node)
	walk = func(n *sheet.Node) {
		if n == nil {
			return
		}
		if n.State == sheet.StateWorking {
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
func collectIDs(nodes []*sheet.Node) []string {
	out := make([]string, 0, len(nodes))
	for _, n := range nodes {
		if n != nil {
			out = append(out, n.SessionID)
		}
	}
	return out
}
