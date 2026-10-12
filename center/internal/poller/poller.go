// Package poller drives the periodic Session Sheet lifecycle loop. The drawn
// canvas is the business path: every cycle the poller recomputes the derived
// Frozen flags, hands each session to the canvas evaluator (entry-3 reminder
// gate + grace eviction) and runs the canvas entry-2 poll chain — there is no
// hardcoded state machine left in Go. The poller itself only owns the timing
// machinery: the 30s tick and the quiet-deadline timer that wakes the canvas
// when a session's threshold passes.
package poller

import (
	"context"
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
	// StopGraceMin is the terminal grace in minutes. The poller no longer
	// reads it: the canvas owns eviction and its grace seconds are a canvas
	// constant. Kept on the config so existing callers keep wiring it.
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
	// Remove deletes a node and its residual subtree.
	Remove(id string)
	// RecomputeFrozenAttrs walks the tree and marks every parent that still
	// has a live child as Frozen; State is left alone because the canvas
	// owns it. The poller runs this once per cycle before evaluating nodes.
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

// OverridesAPI is the narrow view the Poller keeps on the user threshold
// table. Reserved: overrides are applied by the event/canvas write path; the
// poller no longer self-heals QuietSeconds on the sheet.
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

	// canvasEval, when set, carries the per-session decision (reminder gate +
	// grace eviction) into the node-canvas engine: entry-3 semantics executed
	// as drawn. There is no hardcoded fallback left — an install whose canvas
	// carries no 1s Timer gets a no-op evaluator (the drawn chain stays idle).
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
// The hook receives the session to evaluate; the drawn flow decides (and
// reports its own errors) — the poller has no hardcoded fallback.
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

// fireDeadlines evaluates every active-class session whose quiet deadline has
// passed, through the canvas (EvaluateSession). The queue's cooldown gate
// (LastRemindedAt + QuietSeconds) prevents deadline fires from fanning out
// into repeated reminders. Each EvaluateSession re-arms the next deadline
// (see refreshDeadline), so the loop continues.
func (p *Poller) fireDeadlines(ctx context.Context) {
	now := time.Now()
	for _, n := range p.sheet.SnapshotAll() {
		if n == nil || n.StateClassValue() != sheet.StateClassActive || n.Frozen || n.LastValidAt <= 0 {
			continue
		}
		next := reminderAt(n)
		if !next.After(now) {
			p.EvaluateSession(n.SessionID) // the canvas decides (remind / evict)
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
		if n == nil || n.StateClassValue() != sheet.StateClassActive || n.Frozen || n.LastValidAt <= 0 {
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

// pollOnce runs a single poll cycle. It is safe to call from a single goroutine
// only; Run is the canonical caller.
func (p *Poller) pollOnce(ctx context.Context) {
	// Skip when no eye is connected so we do not mass-prune the sheet
	// during the design-mandated 1h eye outage grace period.
	if !p.eye.IsConnected() {
		return
	}

	beforeClasses := classesByID(p.sheet.Snapshot())
	// The drawn flow owns State (and StateColor), so the built-in path must
	// only recompute the derived Frozen flags, never promote/demote State
	// behind the canvas' back.
	p.sheet.RecomputeFrozenAttrs()
	snapshot := p.sheet.Snapshot()
	p.recordSubsessionTransitions(beforeClasses, snapshot)
	if len(snapshot) == 0 {
		// Nothing to poll; make sure a stale quiet-deadline timer cannot fire
		// for sessions that have since been removed.
		p.refreshDeadline(time.Now())
		return
	}

	// Entry-2 canvas takeover: the chain queries every session itself
	// (查询 EYE) and decides state as drawn. Without an evaluator the canvas
	// carries no 30s poll chain (older/custom canvases), so there is nothing
	// to run — the hardcoded query + outcome loop was deleted.
	if p.pollResultEval != nil {
		_ = p.pollResultEval()
	}

	// Walk every session through the canvas evaluator (children first): the
	// drawn flow owns the per-session decision (reminder gate + grace
	// eviction). The walk itself is the canvas-first dispatch; it does not
	// touch state or clocks in Go.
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

// evaluateNode applies the canvas' per-node decision (reminder gate, grace
// eviction) to n. It is shared by WalkAndEnqueue (whole-tree walk) and
// EvaluateSession (single-session, immediate re-evaluation after a Center
// state mutation). The drawn flow is the only decision maker: there is no
// hardcoded fallback, and the canvas reports its own execution errors.
func (p *Poller) evaluateNode(n *sheet.Node) {
	if n == nil || p.canvasEval == nil {
		return
	}
	_ = p.canvasEval(n.SessionID)
}

// EvaluateSession immediately re-evaluates a single session through the canvas,
// without waiting for the next poll cycle. Center calls this after an
// eye-originated state mutation (active, stop, /boss threshold, boss_stop) so
// the drawn entry-3 chain can wake the reminder queue at once. The queue's
// pending set deduplicates across both paths, so an already-pending session is
// not enqueued twice. Sessions removed from the sheet are no-ops.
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
// At each node it hands the session to the canvas evaluator, which owns the
// reminder gate and grace eviction (there is no hardcoded decision left).
// Nodes marked Frozen by RecomputeFrozenAttrs are still walked — the canvas
// decides what to do with them.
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

// classesByID maps every node in a flat snapshot to its canvas-written
// lifecycle class. The flat snapshot already contains every node exactly once,
// so no tree walk is needed.
func classesByID(nodes []*sheet.Node) map[string]string {
	classes := make(map[string]string, len(nodes))
	for _, n := range nodes {
		if n != nil {
			classes[n.SessionID] = n.StateClassValue()
		}
	}
	return classes
}

// recordSubsessionTransitions logs when a session enters or leaves the waiting
// class (parents waiting on live children) around a canvas run. The class, not
// the state name, decides — a renamed state keeps being observed.
func (p *Poller) recordSubsessionTransitions(before map[string]string, after []*sheet.Node) {
	for sessionID, class := range classesByID(after) {
		switch {
		case class == sheet.StateClassWaiting && before[sessionID] != sheet.StateClassWaiting:
			p.recordActivity(sessionID, activitylog.ActionSubsessionWorking, activitylog.ResultNone, "")
			p.recordSubsessionDecision(sessionID, "subsession_working")
		case class == sheet.StateClassActive && before[sessionID] == sheet.StateClassWaiting:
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
