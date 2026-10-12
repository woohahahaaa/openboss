// Package sheet implements the Session Sheet: the in-memory forest of
// session nodes that the Poller refreshes, the reminder queue reads, and the
// TUI renders. All exported operations are safe for concurrent use.
//
// Activity is stored as an absolute timestamp (lastActivityAt) rather than a
// counter, so a snapshot taken at any moment reports a correct idle age
// without the caller having to tick it forward.
package sheet

import (
	"bytes"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"sync"
	"time"
)

// Lifecycle states describe Center's authoritative view of a session.
const (
	StateWorking           = "working"
	StateStopped           = "stopped"
	StateSick              = "sick"
	StateRemindFailed      = "remind_failed"
	StateError             = "system_error"
	StateDeleted           = "deleted"
	StateSubsessionWorking = "subsession_working"
	StateArchived          = "archived"
	// StateParentArchived is a session whose own record is alive but whose
	// direct parent is archived (canvas 入口2 的父级归档判定). It is treated
	// exactly like archived: no reminders, revoked by real activity or a
	// successful poll, and evicted after the same terminal grace.
	StateParentArchived = "parent_archived"
)

// Lifecycle classes are the canvas-written, name-independent grouping of the
// state labels above: the Go side compares classes, never state spellings, so
// renaming a state on the canvas cannot silently change Center's behaviour.
const (
	// StateClassActive = the session is working right now.
	StateClassActive = "active"
	// StateClassWaiting = the session waits on live children.
	StateClassWaiting = "waiting"
	// StateClassTerminal = the session is finished garbage (stopped / failed /
	// deleted / archived …) and is evicted after the terminal grace.
	StateClassTerminal = "terminal"
)

// isFinishedState reports whether a node counts as finished garbage for the
// session purge: its canvas-written lifecycle class is terminal (stopped,
// remind-failed, system_error, deleted, archived, parent_archived).
func isFinishedState(n *Node) bool {
	if n == nil {
		return false
	}
	return n.StateClassValue() == StateClassTerminal
}

// StateClassValue returns the node's lifecycle class. The stored class is the
// source of truth (written by the canvas alongside State); when it is empty
// (old persisted rows created before the class column existed) the value is
// derived from the legacy state name — MIGRATION ONLY, so rows keep today's
// behaviour until the canvas rewrites them. sick/unknown names have no class
// (neither live nor finished), exactly like before.
func (n *Node) StateClassValue() string {
	if n == nil {
		return ""
	}
	if c := strings.TrimSpace(n.StateClass); c != "" {
		return c
	}
	switch n.State {
	case StateWorking:
		return StateClassActive
	case StateSubsessionWorking:
		return StateClassWaiting
	case StateStopped, StateRemindFailed, StateError, StateDeleted, StateArchived, StateParentArchived:
		return StateClassTerminal
	}
	return ""
}

// IsLiveChild reports whether the node's lifecycle class counts as live for a
// parent's frozen reconciliation: active (working) or waiting
// (subsession_working).
func (n *Node) IsLiveChild() bool {
	if n == nil {
		return false
	}
	switch n.StateClassValue() {
	case StateClassActive, StateClassWaiting:
		return true
	}
	return false
}

// defaultStopHoldSec is how long a stopped session stays stopped despite
// incoming active events, so trailing activity right after a stop cannot
// instantly revive it. 0 disables the window: any active event revives.
// The eye already suppresses agent trailing activity while stopped and only
// forwards user messages, so the default window is disabled.
const defaultStopHoldSec = 0

// QuietLookup is the narrow view the Sheet needs on the user override table.
// *overrides.Store satisfies it.
type QuietLookup interface {
	// Lookup returns the user-defined quiet threshold for a session, if any.
	Lookup(sessionID string) (quietSeconds int, found bool)
}

// Node is one session in the activity sheet.
type Node struct {
	// SessionID is the OpenCode session identifier; unique across the sheet.
	SessionID string `json:"sessionID" group:"基础信息" desc:"会话唯一标识" kind:"tree"`
	// Agent is the agent software name (e.g. "opencode", "workbuddy") whose
	// eye reported this session's activity.
	Agent string `json:"agentType" group:"基础信息" desc:"上报该会话的 agent（opencode/workbuddy 等）" kind:"agent"`
	// HostID is the host the reporting eye registered from (the eye's
	// register HostID). Stamped on the node (and its ancestors) at creation
	// time from the first report; a session keeps its first host unless the
	// reporting eye's host changes the next time it is (re)created empty.
	// Empty for nodes created by callers that never learned a host.
	HostID string `json:"hostID" group:"基础信息" desc:"上报 eye 所在主机标识" kind:"text"`
	// EyeID is the identity of the eye currently reporting this session
	// (hostID_agentPID_projectID; see the EYE identity helper). It is the
	// routing key for every session-scoped Center → eye interaction: the
	// recorded eye is asked first and only ITS "session not found" is
	// authoritative. Stamped from the reporting eye on every session-scoped
	// frame — the latest reporter owns the session.
	EyeID string `json:"eyeID" group:"基础信息" desc:"上报该会话的 eye 标识（hostID_agentPID_projectID）" kind:"text"`
	// SessionName is the human-readable session title, when known.
	SessionName string `json:"sessionName" group:"基础信息" desc:"会话标题" kind:"text"`
	// Project is the agent-reported project/workspace identity for this
	// session (opencode directory, workbuddy project name, etc). "-1" (or
	// empty) means the agent has no project concept for this session.
	Project string `json:"projectID" group:"基础信息" desc:"会话所属工作区/项目" kind:"text"`
	// ProjectName is the human-readable name of the project/workspace the
	// session belongs to, as reported by the eye alongside Project (opencode
	// project name, workspace label, …). Empty when the agent reported none.
	ProjectName string `json:"projectName" group:"基础信息" desc:"会话所属项目名称" kind:"text"`
	// Model is the model ID (providerID/modelID) used by the session, when known.
	Model string `json:"model" group:"基础信息" desc:"会话使用的模型" kind:"text"`
	// ChildSessionID lists the direct child session IDs, semicolon-separated,
	// as directly reported by the host (the downward link). Left empty when
	// the host cannot enumerate its children — Center never fills it in by
	// reversing the parent links. The tree is rebuilt from this and
	// ParentSessionID together, with UpdatedAt arbitrating a conflict.
	ChildSessionID string `json:"childSessionID" group:"基础信息" desc:"子会话 ID（EYE 直接上报的向下关系，多个用分号分隔）" kind:"children"`
	// ParentSessionID is the direct parent session ID as reported by the
	// host (the upward link). It is the primary hierarchy input: Center
	// attaches this node under ParentSessionID. Empty for root sessions or
	// hosts that cannot report a parent. When both this upward link and a
	// parent's downward ChildSessionID claim an edge, UpdatedAt arbitrates.
	ParentSessionID string `json:"parentSessionID" group:"基础信息" desc:"父会话 ID（EYE 直接上报的向上关系）" kind:"text"`
	// State is Center's authoritative lifecycle state.
	State string `json:"state" group:"生命周期" desc:"生命周期状态（working/stopped/sick/deleted/archived 等）" kind:"state"`
	// StateClass is the state's canvas-written lifecycle class
	// (active/waiting/terminal) — the name-independent value the Go side
	// compares, so renaming a state on the canvas cannot change behaviour.
	// Empty on rows persisted before the column existed: StateClassValue
	// falls back to the legacy state name for those.
	StateClass string `json:"stateClass" group:"生命周期" desc:"生命周期分类（active/waiting/terminal，由画布写入）" kind:"text"`
	// StateColor is the display color of the state dot. It is the single
	// source of truth for the color: the canvas node flow writes it and every
	// reader (session sheet, logs) shows this value verbatim — nothing
	// derives a color from State.
	StateColor string `json:"stateColor" group:"生命周期" desc:"状态圆点颜色" kind:"color"`
	// EndAt is the unix-seconds timestamp when the session entered an
	// expiring terminal state (stopped / sick / remind_failed); 0 means not
	// terminal. Terminal nodes are exempt from reminders and are removed
	// after the stop grace period unless new activity revives them.
	EndAt int64 `json:"endAt" group:"生命周期" desc:"终结时刻（stopped/sick/remind_failed）" kind:"epoch"`
	// Frozen marks a parent whose own clock is suspended: it has at least one
	// child still in Normal state (working or recently active). Frozen
	// parents are exempt from quiet-clock accumulation and reminder
	// evaluation; their children are processed normally. Recomputed by the
	// poller each cycle. Serialised so every field reaches the sheet page.
	Frozen bool `json:"frozen" group:"生命周期" desc:"有运行中子会话时父节点被冻结" kind:"bool"`
	// QuietSeconds is the idle threshold after which a reminder is due.
	QuietSeconds int `json:"quietSeconds" group:"监工提醒" desc:"安静多久后触发提醒（秒）" kind:"num"`
	// LastValidAt is the unix-seconds timestamp of the last confirmed activity.
	LastValidAt int64 `json:"lastWorkingAt" group:"监工提醒" desc:"最后一次确认活动的时刻" kind:"epoch"`
	// ReminderedCount is how many reminders have been sent for this session.
	ReminderedCount int `json:"reminderedCount" group:"监工提醒" desc:"已发送的提醒次数" kind:"num"`
	// RemindFailedCount is how many reminder sends have failed for this session.
	RemindFailedCount int `json:"remindFailedCount" group:"监工提醒" desc:"提醒发送失败的次数" kind:"num"`
	// LastRemindedAt is the unix-seconds timestamp of the last successful
	// reminder send. Cooldown for the reminder gate: a session is not
	// re-enqueued until a full quiet window has elapsed since the last
	// reminder, so a session that stays quiet is not reminded on every poll.
	LastRemindedAt int64 `json:"lastRemindedAt" group:"监工提醒" desc:"上次提醒发送的时刻" kind:"epoch"`
	// ProgressReportedAt is the unix-seconds timestamp of the latest
	// boss_progress report (A). Every report refreshes it, including one
	// that carries no numbers (skip); it is the start point of the
	// on-screen countdown.
	ProgressReportedAt int64 `json:"progressReportedAt" group:"进度汇报提醒" desc:"Agent 汇报进度的时刻" kind:"epoch"`
	// ProgressPercent is the agent's own estimate of completion (0..100),
	// nil when the agent did not supply it on the latest report.
	ProgressPercent *int `json:"progressPercent" group:"进度汇报提醒" desc:"Agent 汇报的进度百分比" kind:"num"`
	// RemainingSeconds is the agent's own estimate of remaining time, nil
	// when the agent did not supply it on the latest report.
	RemainingSeconds *int64 `json:"remainingSeconds" group:"进度汇报提醒" desc:"Agent 汇报的剩余秒数" kind:"num"`
	// ProgressRemindedAt is the unix-seconds timestamp of the last successful
	// progress-reminder send (D). 0 = never reminded; the polling entry
	// initializes it to now on first sight.
	ProgressRemindedAt int64 `json:"progressRemindedAt" group:"进度汇报提醒" desc:"上次进度提醒发送时刻" kind:"epoch"`
	// NotFoundStreak is the number of consecutive poll cycles that returned
	// not_found / no-session. Resets to 0 on any successful poll. Used to
	// debounce a single bad query before declaring a session deleted.
	NotFoundStreak int `json:"notFoundStreak" group:"center主动轮查询 eye" desc:"连续轮询找不到的次数" kind:"num"`
	// NotFoundStreakAt is the unix-seconds timestamp of the first poll in
	// the current not_found streak (0 when streak is empty). Combined with
	// NotFoundStreak to require both count AND elapsed time before deletion.
	NotFoundStreakAt int64 `json:"notFoundStreakAt" group:"center主动轮查询 eye" desc:"连续找不到计数的起始时刻" kind:"epoch"`
	// PollErrorStreak is the number of consecutive poll cycles whose query
	// FAILED (owner eye unreachable, timeout, capability error) rather than
	// answering. The canvas keeps a session working through a short blip and
	// only flips it to system_error after this reaches its threshold; the
	// terminal grace then reclaims a session whose owner never comes back.
	PollErrorStreak int `json:"pollErrorStreak" group:"center主动轮查询 eye" desc:"连续查询出错次数（owner 不可达/超时等）" kind:"num"`
	// PollErrorStreakAt is the unix-seconds timestamp of the first error in the
	// current streak (0 when the streak is empty), so a canvas condition can
	// tell a fresh streak from an ongoing one.
	PollErrorStreakAt int64 `json:"pollErrorStreakAt" group:"center主动轮查询 eye" desc:"连续查询出错计数的起始时刻" kind:"epoch"`
	// UpdatedAt is the unix-seconds timestamp of the host's most recent update
	// to this session's own record (e.g. opencode session.time.updated),
	// reported by the EYE. It is the arbitration key for hierarchy conflicts:
	// when an upward claim (this node's ParentSessionID) and a downward claim
	// (a parent's ChildSessionID) disagree, the claim carrying the newer
	// UpdatedAt wins.
	UpdatedAt int64 `json:"updatedAt" group:"基础信息" desc:"主机最近更新该会话数据的时刻（层级冲突时新者为准）" kind:"epoch"`
	// Parent is the owning node; nil for roots. Transient, never serialised.
	Parent *Node `json:"-"`
	// Children are the sub-sessions spawned by this session. In-memory tree
	// only: never serialised. The flat wire format carries the links via
	// childSessionID and rebuilds this pointer tree on load.
	Children []*Node `json:"-"`
}

// SheetField describes one sheet node field for display: its group, a
// one-line remark and the render kind the sheet page uses. Derived from the
// Node struct tags, which are the single source of truth.
type SheetField struct {
	Key   string `json:"key"`
	Group string `json:"group"`
	Desc  string `json:"desc"`
	Kind  string `json:"kind"`
}

// SheetFields returns every serialised sheet node field with its display
// group, remark and render kind, in struct field order. Name, group, remark
// and kind all come from the Node field declaration itself (json/group/desc/
// kind tags): renaming a field or editing its metadata propagates to the
// sheet page automatically, with no second list to keep in sync.
func SheetFields() []SheetField {
	t := reflect.TypeOf(Node{})
	out := make([]SheetField, 0, t.NumField())
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		name := strings.Split(f.Tag.Get("json"), ",")[0]
		if name == "" || name == "-" {
			continue
		}
		out = append(out, SheetField{
			Key:   name,
			Group: f.Tag.Get("group"),
			Desc:  f.Tag.Get("desc"),
			Kind:  f.Tag.Get("kind"),
		})
	}
	return out
}

// Sheet is the thread-safe forest of session nodes.
type Sheet struct {
	mu    sync.RWMutex
	roots []*Node
	index map[string]*Node

	lookupQuiet  func(string) (int, bool)
	defaultQuiet func() int
	nowFn        func() int64
	stopHoldSec  int
	// reminderSink, when set, is called after every reminder-cooldown mutation
	// so a caller can persist lastRemindedAt/count across restarts. It receives
	// the sessionID plus the mutated node values. Called with the sheet lock
	// held, so it MUST NOT call back into s. nil disables persistence.
	reminderSink func(id string, lastRemindedAt int64, count int)
}

// New constructs an empty Sheet. quietDefaultMin is the fallback threshold
// in minutes for sessions with no user override; ov may be nil. The node's
// per-session QuietSeconds stays in seconds for the per-second counter, so
// the minute value is multiplied here.
func New(quietDefaultMin int, ov QuietLookup) *Sheet {
	if quietDefaultMin <= 0 {
		quietDefaultMin = 5
	}
	s := &Sheet{
		index:        make(map[string]*Node),
		defaultQuiet: func() int { return quietDefaultMin * 60 },
		nowFn:        func() int64 { return time.Now().Unix() },
		stopHoldSec:  defaultStopHoldSec,
	}
	if ov != nil {
		s.lookupQuiet = ov.Lookup
	}
	return s
}

// SetLookupQuiet replaces the per-session override lookup. Pass nil to clear.
func (s *Sheet) SetLookupQuiet(fn func(string) (int, bool)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lookupQuiet = fn
}

// SetDefaultQuiet replaces the fallback quiet-threshold provider. nil is ignored.
func (s *Sheet) SetDefaultQuiet(fn func() int) {
	if fn == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.defaultQuiet = fn
}

// SetNowFn replaces the wall-clock source used for idle-age and grace-period
// math. Pass nil to restore time.Now. Primarily for tests that want
// deterministic clocks.
func (s *Sheet) SetNowFn(fn func() int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if fn == nil {
		fn = func() int64 { return time.Now().Unix() }
	}
	s.nowFn = fn
}

// SetReminderSink installs a callback invoked after every reminder-cooldown
// mutation (SetLastRemindedAt, IncReminderedCount, ResetReminder). It is the
// persistence hook: it fires with the node's post-mutation lastRemindedAt and
// count so a caller can mirror the cooldown to disk and survive a restart.
// Pass nil to disable. The callback runs with the sheet lock held and must
// not call back into the Sheet.
func (s *Sheet) SetReminderSink(fn func(id string, lastRemindedAt int64, count int)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reminderSink = fn
}

// ReminderState returns the current cooldown values for a session.
func (s *Sheet) ReminderState(id string) (lastRemindedAt int64, count int) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if n, ok := s.index[id]; ok {
		return n.LastRemindedAt, n.ReminderedCount
	}
	return 0, 0
}

// RestoreReminder seeds the cooldown anchor and count for a session, typically
// from persisted state after a restart when the session first reappears. It is
// the complement of the reminder sink. Does not re-invoke the sink.
func (s *Sheet) RestoreReminder(id string, lastRemindedAt int64, count int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if n, ok := s.index[id]; ok {
		n.LastRemindedAt = lastRemindedAt
		n.ReminderedCount = count
	}
}

// SetLastActivityAt overwrites the node's last-activity timestamp. Exposed
// so tests in other packages can seed a deterministic idle age without
// reaching into the unexported field.
func (s *Sheet) SetLastActivityAt(id string, ts int64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, ok := s.index[id]
	if !ok {
		return false
	}
	n.LastValidAt = ts
	return true
}

// SetStopHoldSec overrides the stop-protection window in seconds; 0 revives
// stopped sessions on any activity. Primarily for tests.
func (s *Sheet) SetStopHoldSec(sec int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if sec < 0 {
		sec = 0
	}
	s.stopHoldSec = sec
}

// LookupQuiet returns the user override for a session, if one is configured.
func (s *Sheet) LookupQuiet(id string) (int, bool) {
	s.mu.RLock()
	fn := s.lookupQuiet
	s.mu.RUnlock()
	if fn == nil {
		return 0, false
	}
	return fn(id)
}

// quietFor resolves the initial threshold for a new node. Caller holds s.mu.
// 静默阈值不再在入表时给默认值：新节点 QuietSeconds=0（空），由入口3 扫表
// 链发现为空时用画布常量节点填入（仅保留每会话显式覆盖）。
func (s *Sheet) quietFor(id string) int {
	if s.lookupQuiet != nil {
		if q, ok := s.lookupQuiet(id); ok && q > 0 {
			return q
		}
	}
	return 0
}

// Snapshot returns every node on the sheet as one FLAT, depth-first list —
// no nesting. The tree shape is carried by each node's parentSessionID /
// childSessionID (the host-reported links, either of which may be empty): a
// reader rebuilds parent/child relations by looking nodes up by ID. Idle age
// is derived by readers from LastValidAt and their own wall clock.
func (s *Sheet) Snapshot() []*Node {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return snapshotFlatLocked(s.roots, "")
}

// SnapshotForAgent returns the flat snapshot restricted to the nodes reported
// by one agent; nodes owned by other agents are excluded.
func (s *Sheet) SnapshotForAgent(agent string) []*Node {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return snapshotFlatLocked(s.roots, agent)
}

// snapshotFlatLocked clones every reachable node into one flat list in
// depth-first order. Each copy carries only the stored (EYE-reported)
// hierarchy fields — ParentSessionID/ChildSessionID are never synthesized
// here — and no Parent pointer / no nested Children. Caller holds s.mu.
func snapshotFlatLocked(roots []*Node, agentFilter string) []*Node {
	out := make([]*Node, 0, len(roots))
	var walk func(n *Node)
	walk = func(n *Node) {
		if n == nil {
			return
		}
		if agentFilter == "" || n.Agent == agentFilter {
			c := *n
			c.Parent = nil
			c.Children = nil
			out = append(out, &c)
		}
		for _, ch := range n.Children {
			walk(ch)
		}
	}
	for _, r := range roots {
		walk(r)
	}
	return out
}

// childSessionIDs joins the direct child session IDs with ';' (empty for a
// All returns every live node in depth-first order, for bulk iteration.
// The returned pointers alias sheet state; treat reads as advisory.
func (s *Sheet) All() []*Node {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []*Node
	var walk func(n *Node)
	walk = func(n *Node) {
		if n == nil {
			return
		}
		out = append(out, n)
		for _, c := range n.Children {
			walk(c)
		}
	}
	for _, r := range s.roots {
		walk(r)
	}
	return out
}

// RecomputeFrozenAttrs recomputes the derived Frozen flags: a parent with at
// least one live direct child is marked Frozen so its idle clock is suspended.
// State is never rewritten — the canvas node flow owns that decision, and the
// built-in promotion/demotion would otherwise fight the canvas (and leave
// StateColor stale). Called by the poller each cycle and after a sheet load.
func (s *Sheet) RecomputeFrozenAttrs() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.recomputeFrozenLocked()
}

// recomputeFrozenLocked is the shared walk behind RecomputeFrozenAttrs.
func (s *Sheet) recomputeFrozenLocked() {
	var walk func(n *Node) bool
	walk = func(n *Node) bool {
		if n == nil {
			return false
		}
		frozen := false
		for _, c := range n.Children {
			if walk(c) {
				frozen = true
			}
			if isLiveChild(c) {
				frozen = true
			}
		}
		n.Frozen = frozen
		return frozen
	}
	for _, r := range s.roots {
		walk(r)
	}
}

// isLiveChild reports whether c counts as live for the parent's frozen
// reconciliation, based on its canvas-written lifecycle class (active or
// waiting).
func isLiveChild(c *Node) bool {
	if c == nil {
		return false
	}
	return c.IsLiveChild()
}

// hasLiveDirectChild reports whether n has at least one direct child that
// isLiveChild considers live.
func hasLiveDirectChild(n *Node) bool {
	if n == nil {
		return false
	}
	for _, c := range n.Children {
		if isLiveChild(c) {
			return true
		}
	}
	return false
}

// Find returns the live node for a session ID.
func (s *Sheet) Find(id string) (*Node, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, ok := s.index[id]
	if !ok {
		return nil, false
	}
	return n, true
}

// FindWhere takes a composite matcher and returns the live node whose
// identity fields all match. Empty matcher fields are wildcards (not
// constrained): FindWhere("", "", id) is exactly Find(id). Nodes are
// matched by full equality on hostID / agentID / sessionID; when multiple
// nodes match (e.g. a session id that appears under two agents because the
// matcher leaves agent empty), the node with the lexicographically smallest
// sessionID wins so the result is stable.
func (s *Sheet) FindWhere(hostID, agentID, sessionID string) (*Node, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var best *Node
	bestKey := ""
	for _, n := range s.index {
		if hostID != "" && n.HostID != hostID {
			continue
		}
		if agentID != "" && n.Agent != agentID {
			continue
		}
		if sessionID != "" && n.SessionID != sessionID {
			continue
		}
		if best == nil || n.SessionID < bestKey {
			best = n
			bestKey = n.SessionID
		}
	}
	if best == nil {
		return nil, false
	}
	return best, true
}

// UpsertActive ensures the session and every ancestor in ancestors exist,
// wires them into a single chain, and marks each node active at unix-seconds now.
// ancestors is root-first; the last element is the immediate parent of id.
// Self-references are ignored to keep a malformed eye payload from
// corrupting the sheet.
func (s *Sheet) UpsertActive(id string, ancestors []string, now int64) *Node {
	return s.upsertActiveLocked("", "", id, ancestors, now, true)
}

// UpsertActiveFor is UpsertActive with the reporting agent recorded on the
// node (and on any ancestors created along the way). Center uses it to
// bucket sessions per agent so each agent's sheet view stays separate.
func (s *Sheet) UpsertActiveFor(agent, id string, ancestors []string, now int64) *Node {
	return s.upsertActiveLocked(agent, "", id, ancestors, now, true)
}

// UpsertActiveForHost is UpsertActiveFor with the reporting host recorded on
// the node as well. hostID is the host the reporting eye registered from;
// it is stamped only when the node (or ancestor) has none yet, so a session
// keeps the host that first created it.
func (s *Sheet) UpsertActiveForHost(agent, hostID, id string, ancestors []string, now int64) *Node {
	return s.upsertActiveLocked(agent, hostID, id, ancestors, now, true)
}

// EnsureFor records eye ownership and tree topology without treating the
// event as activity for an existing node.
func (s *Sheet) EnsureFor(agent, id string, ancestors []string, now int64) *Node {
	return s.upsertActiveLocked(agent, "", id, ancestors, now, false)
}

// EnsureForHost is EnsureFor with the reporting host recorded (same
// stamping semantics as UpsertActiveForHost).
func (s *Sheet) EnsureForHost(agent, hostID, id string, ancestors []string, now int64) *Node {
	return s.upsertActiveLocked(agent, hostID, id, ancestors, now, false)
}

// EnsureNodeForHost is the state-neutral activity observer: it only ensures
// the session (and ancestors) exist as sheet nodes and stamps the reporting
// agent/host — it never touches State, LastValidAt or any
// other managed column. State and clock decisions belong to the canvas node
// flow (entry-1), which runs afterwards and reads the true current state.
// New nodes are born in the ensureLocked default (working, clock now), which
// matches what the canvas entry-1 chains would write for any fresh activity.
func (s *Sheet) EnsureNodeForHost(agent, hostID, id string, ancestors []string) *Node {
	if id == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.nowFn()
	var prev *Node
	for _, a := range ancestors {
		// Stop at the first self-reference or empty slot: ancestors are
		// root-first, so anything after a self-reference can't be a real
		// ancestor and is silently dropped.
		if a == "" || a == id {
			break
		}
		prev = s.ensureLocked(a, prev, now)
		if agent != "" && prev.Agent == "" {
			prev.Agent = agent
		}
		if hostID != "" && prev.HostID == "" {
			prev.HostID = hostID
		}
	}
	n := s.ensureLocked(id, prev, now)
	if agent != "" && n.Agent == "" {
		n.Agent = agent
	}
	if hostID != "" && n.HostID == "" {
		n.HostID = hostID
	}
	return n
}

func (s *Sheet) upsertActiveLocked(agent, hostID, id string, ancestors []string, now int64, touch bool) *Node {
	if id == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if now <= 0 {
		now = s.nowFn()
	}

	var prev *Node
	for _, a := range ancestors {
		// Stop at the first self-reference or empty slot: ancestors are
		// root-first, so anything after a self-reference can't be a real
		// ancestor and is silently dropped.
		if a == "" || a == id {
			break
		}
		prev = s.ensureLocked(a, prev, now)
		if agent != "" && prev.Agent == "" {
			prev.Agent = agent
		}
		if hostID != "" && prev.HostID == "" {
			prev.HostID = hostID
		}
	}
	n := s.ensureLocked(id, prev, now)
	if agent != "" && n.Agent == "" {
		n.Agent = agent
	}
	if hostID != "" && n.HostID == "" {
		n.HostID = hostID
	}

	if !touch {
		// 纯存在性上报（EnsureFor*）：只保节点与树，不碰活动时钟。
		// State 的复活由画布入口1 链决定，Go 侧不再代改。
		return n
	}
	for cur := n; cur != nil; cur = cur.Parent {
		if cur.Frozen {
			// A parent whose clock is suspended must not be reset by its
			// child's activity; the poller will keep the child's clock ticking
			// while this node stays frozen.
			continue
		}
		if cur.State == StateArchived || cur.State == StateParentArchived {
			continue
		}
		cur.LastValidAt = now
		// Reminder count is NOT cleared here: resetting the reminder episode
		// is a separate action (ResetReminder) with its own trigger
		// conditions, applied by the caller.
	}
	return n
}

// ensureLocked returns the node for id, creating it (and attaching it to
// parent) if needed. Caller holds s.mu.
func (s *Sheet) ensureLocked(id string, parent *Node, now int64) *Node {
	if n, ok := s.index[id]; ok {
		if parent != nil && n.Parent == nil && parent != n {
			s.detachLocked(n)
			n.Parent = parent
			parent.Children = append(parent.Children, n)
			// Record the reported upward link so the relation survives
			// persistence (the field is the host's own claim, never
			// synthesized later).
			n.ParentSessionID = parent.SessionID
		}
		return n
	}
	n := &Node{
		SessionID:    id,
		QuietSeconds: s.quietFor(id),
		State:        StateWorking,
		LastValidAt:  now,
	}
	if parent != nil {
		n.Parent = parent
		parent.Children = append(parent.Children, n)
		n.ParentSessionID = parent.SessionID
	} else {
		s.roots = append(s.roots, n)
	}
	s.index[id] = n
	return n
}

// detachLocked unlinks n from its parent or from the root list. Caller holds s.mu.
func (s *Sheet) detachLocked(n *Node) {
	if n.Parent != nil {
		n.Parent.Children = removeChild(n.Parent.Children, n)
		n.Parent = nil
		return
	}
	s.roots = removeChild(s.roots, n)
}

// removeChild returns list without target, preserving order.
func removeChild(list []*Node, target *Node) []*Node {
	out := list[:0]
	for _, c := range list {
		if c != target {
			out = append(out, c)
		}
	}
	return out
}

// SetHierarchy records a session's host-reported hierarchy facts: the direct
// parent session ID (upward link) and the host's own record-update timestamp.
// updatedAt is monotonic per the host, so a stale claim (older than the one
// already stored) is ignored. When parentID is non-empty and its node is
// known (or creatable), the node is (re)attached under it with a cycle guard.
func (s *Sheet) SetHierarchy(id, parentID string, updatedAt int64) {
	if id == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	n, ok := s.index[id]
	if !ok || n == nil {
		return
	}
	if updatedAt > 0 {
		if n.UpdatedAt > updatedAt {
			// Stale claim: the host already reported a newer record update.
			return
		}
		n.UpdatedAt = updatedAt
	}
	parentID = strings.TrimSpace(parentID)
	if parentID == "" || parentID == id {
		return
	}
	n.ParentSessionID = parentID
	parent, ok := s.index[parentID]
	if !ok || parent == nil {
		// The parent has not reported yet: materialize a placeholder root so
		// the edge survives, and let the parent's own first report fill it.
		parent = s.ensureLocked(parentID, nil, s.nowFn())
	}
	s.applyHierarchyLocked(n, parent)
}

// applyHierarchyLocked moves n under parent unless that would create a cycle.
// Caller holds s.mu.
func (s *Sheet) applyHierarchyLocked(n, parent *Node) {
	if n == nil || parent == nil || n == parent {
		return
	}
	for cur := parent; cur != nil; cur = cur.Parent {
		if cur == n {
			return // would create a cycle
		}
	}
	if n.Parent == parent {
		return
	}
	s.detachLocked(n)
	n.Parent = parent
	parent.Children = append(parent.Children, n)
}

// MarkPollResult records authoritative poll results. A not_found / no-session
// poll never alone deletes the session — both the consecutive-miss count
// (NotFoundStreak) AND the wall-clock span of the streak (NotFoundStreakAt)
// must reach their debounce thresholds (3 polls, 3 seconds) before the
// session is moved to StateDeleted. A single bad query or a transient
// serve blip therefore cannot delete a live session; a successful poll at
// any time clears the streak.
func (s *Sheet) MarkPollResult(id string, ok bool, nowSec int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, found := s.index[id]
	if !found {
		return
	}
	if ok {
		n.NotFoundStreak = 0
		n.NotFoundStreakAt = 0
		if n.State == StateError || n.State == StateSick || n.State == StateDeleted || n.State == StateArchived || n.State == StateParentArchived {
			n.State = StateWorking
			n.EndAt = 0
		}
		return
	}
	if n.NotFoundStreakAt == 0 {
		n.NotFoundStreakAt = nowSec
	}
	n.NotFoundStreak++
	const missingPollsToDelete = 3
	const missingSecondsToDelete = 3
	if n.NotFoundStreak >= missingPollsToDelete && nowSec-n.NotFoundStreakAt >= missingSecondsToDelete {
		n.State = StateDeleted
	}
}

// MarkPollError transitions a working session to error after its global idle
// threshold elapses. It leaves poll diagnostics and valid activity untouched.
func (s *Sheet) MarkPollError(id string, now int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if n, ok := s.index[id]; ok && n.State == StateWorking {
		n.State = StateError
	}
}

// MarkInactivityError transitions a working session to the terminal error state.
func (s *Sheet) MarkInactivityError(id string) {
	s.MarkPollError(id, 0)
}

// MarkDeleted retains a session whose poll returned not-found.
func (s *Sheet) MarkDeleted(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if n, ok := s.index[id]; ok {
		n.State = StateDeleted
	}
}

// MarkArchived marks a session whose eye reports it as archived. Like
// deleted/error the node is retained so the poller keeps polling it; as long
// as it stays archived it is ignored, and a later non-archived poll result
// clears the state via MarkPollResult.
func (s *Sheet) MarkArchived(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if n, ok := s.index[id]; ok {
		n.State = StateArchived
	}
}

// UpdateSessionName overwrites the display name of a session.
func (s *Sheet) UpdateSessionName(id, name string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if n, ok := s.index[id]; ok {
		n.SessionName = name
	}
}

// AgentForSession returns the agent that owns a session in the sheet (the
// persisted index survives restarts). ok=false when the session is unknown.
func (s *Sheet) AgentForSession(sessionID string) (agent string, ok bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	n, ok := s.index[sessionID]
	if !ok || n == nil || n.Agent == "" {
		return "", false
	}
	return n.Agent, true
}

// UpdateSessionModel overwrites the model of a session.
func (s *Sheet) UpdateSessionModel(id, model string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if n, ok := s.index[id]; ok {
		n.Model = model
	}
}

// UpdateProject overwrites the project/workspace identity of a session.
func (s *Sheet) UpdateProject(id, project string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if n, ok := s.index[id]; ok {
		n.Project = project
	}
}

// UpdateProjectName overwrites the human-readable project/workspace name of a
// session. Empty means the agent reported no name; the caller only writes a
// non-empty value so a session keeps whatever name it last learned.
func (s *Sheet) UpdateProjectName(id, name string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if n, ok := s.index[id]; ok {
		n.ProjectName = name
	}
}

// UpdateEyeID records the eye that owns a session (the reporting eye's
// identity, stamped on every session-scoped frame). The latest reporter wins:
// a session that moves between eyes (workspace reopened in another process)
// keeps being routable without any separate pairing state machine.
func (s *Sheet) UpdateEyeID(id, eyeID string) {
	if id == "" || eyeID == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if n, ok := s.index[id]; ok {
		n.EyeID = eyeID
	}
}

// EyeIDOf returns the recorded owner eye of a session ("" when unknown). It is
// the routing key for session-scoped Center → eye requests.
func (s *Sheet) EyeIDOf(id string) string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if n, ok := s.index[id]; ok && n != nil {
		return n.EyeID
	}
	return ""
}

// UpdateHierarchy records the host-reported parent link and record-update time
// for a session (a thin wrapper over SetHierarchy, exposed on the narrow view
// the poller depends on).
func (s *Sheet) UpdateHierarchy(id, parentID string, updatedAt int64) {
	s.SetHierarchy(id, parentID, updatedAt)
}

// UpdateProgress stores the agent's latest boss_progress report (fields
// A/B/C). Either numeric argument may be nil: nil means the agent omitted
// that field on this report. Every report refreshes ProgressReportedAt; a
// report that omits both numbers (skip) clears the stored percent/remaining.
// ProgressRemindedAt (D) is untouched — only a reminder send moves it.
//
// No-op when the session is unknown.
func (s *Sheet) UpdateProgress(id string, percent *int, remainingSeconds *int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, ok := s.index[id]
	if !ok {
		return
	}
	n.ProgressReportedAt = s.nowFn()
	n.ProgressPercent = percent
	n.RemainingSeconds = remainingSeconds
}

// SetProgressRemindedAt records the moment a progress reminder was sent (D).
// Exposed so the polling entry and tests can pin a deterministic reminder age.
func (s *Sheet) SetProgressRemindedAt(id string, at int64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, ok := s.index[id]
	if !ok {
		return false
	}
	n.ProgressRemindedAt = at
	return true
}

// SetProgressReportedAt seeds the last-progress-report timestamp. Exposed so
// restores and tests can pin a deterministic report age.
func (s *Sheet) SetProgressReportedAt(id string, at int64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, ok := s.index[id]
	if !ok {
		return false
	}
	n.ProgressReportedAt = at
	return true
}

// ClearProgress removes every progress value (all four fields). Called when
// the session is stopped (boss stop / 100% / 0s): the next episode starts
// clean, and the polling entry re-initializes what it needs.
func (s *Sheet) ClearProgress(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, ok := s.index[id]
	if !ok {
		return false
	}
	n.ProgressReportedAt = 0
	n.ProgressPercent = nil
	n.RemainingSeconds = nil
	n.ProgressRemindedAt = 0
	return true
}

// IsRoot reports whether the session exists and has no parent node.
func (s *Sheet) IsRoot(id string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	n, ok := s.index[id]
	if !ok {
		return false
	}
	return n.Parent == nil
}

// SnapshotRoots returns a deep copy of every root (main) session node. Used
// by the progress-reminder scan, which only ever targets main sessions.
func (s *Sheet) SnapshotRoots() []*Node {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]*Node, 0, len(s.roots))
	for _, r := range s.roots {
		out = append(out, snapshotLocked(r))
	}
	return out
}

// IncReminderedCount increments the reminder counter and returns the new value.
// It returns 0 when the session is no longer on the sheet.
func (s *Sheet) IncReminderedCount(id string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, ok := s.index[id]
	if !ok {
		return 0
	}
	n.ReminderedCount++
	return n.ReminderedCount
}

// SetLastRemindedAt records the wall-clock timestamp of the last successful
// reminder send. The poller's reminder gate uses it as a cooldown: a session
// is not re-enqueued until an entire quiet window has elapsed since the last
// reminder, so a session that stays quiet cannot be bombarded on every poll
// cycle or idle event.
func (s *Sheet) SetLastRemindedAt(id string, at int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if n, ok := s.index[id]; ok {
		n.LastRemindedAt = at
		s.fireReminderSinkLocked(id, n)
	}
}

// SnapshotNode returns a deep copy of the node under the sheet lock, so a
// caller can read and mutate it without racing the reminder goroutine's
// lock-protected writes (IncReminderedCount / SetLastRemindedAt) or other
// event paths. Returns nil when the session is gone.
func (s *Sheet) SnapshotNode(id string) *Node {
	s.mu.RLock()
	defer s.mu.RUnlock()
	n, ok := s.index[id]
	if !ok {
		return nil
	}
	return snapshotLocked(n)
}

// SnapshotAll returns a deep copy of every node on the sheet, taken under the
// sheet lock. Use for bulk reads (deadline computation) so no field is ever
// read outside the lock the writers hold.
func (s *Sheet) SnapshotAll() []*Node {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]*Node, 0, len(s.index))
	for _, n := range s.index {
		out = append(out, snapshotLocked(n))
	}
	return out
}

// snapshotLocked deep-copies n and its subtree. Caller must hold s.mu (R or
// exclusive).
func snapshotLocked(n *Node) *Node {
	c := *n
	c.Parent = nil
	c.Children = cloneChildren(n.Children)
	return &c
}

func cloneChildren(children []*Node) []*Node {
	if len(children) == 0 {
		return nil
	}
	out := make([]*Node, len(children))
	for i, child := range children {
		if child == nil {
			continue
		}
		c := *child
		c.Parent = nil
		c.Children = cloneChildren(child.Children)
		out[i] = &c
	}
	return out
}

// Stop marks the session as stopped at unix-seconds now. Stopped nodes are
// exempt from reminders and are removed after the stop grace period unless
// new activity revives them. A node already marked sick keeps the sick
// reason: the abort acknowledgment that follows a reminder cap must not
// downgrade the abnormal stop into a normal stop. No-op when the session
// is not on the sheet.
func (s *Sheet) Stop(id string, now int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if now <= 0 {
		now = s.nowFn()
	}
	if n, ok := s.index[id]; ok {
		if n.State == StateSick {
			return
		}
		n.EndAt = now
		n.State = StateStopped
	}
}

// StopOrSubsession applies the shared stop rule: a session that still has at
// least one live direct child (working / subsession_working) becomes
// subsession_working; otherwise it stops. The canvas applies the same rule in
// the drawn flow; this is the Go-side fallback (polling scan / legacy canvas).
func (s *Sheet) StopOrSubsession(id string, now int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, ok := s.index[id]
	if !ok {
		return
	}
	if hasLiveDirectChild(n) {
		n.State = StateSubsessionWorking
		return
	}
	if n.State == StateSick {
		return
	}
	if now <= 0 {
		now = s.nowFn()
	}
	n.EndAt = now
	n.State = StateStopped
}

// MarkSick retains the session but stops its clock and reminder lifecycle.
// Sick is the abnormal counterpart of Stop and is cleared by new activity.
func (s *Sheet) MarkSick(id string, now int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if now <= 0 {
		now = s.nowFn()
	}
	if n, ok := s.index[id]; ok {
		n.EndAt = now
		n.State = StateSick
	}
}

// MarkRemindFailed marks a session whose reminder sends failed enough times
// in a row as failed-in-reminding. It is a substate of stopped: the node
// keeps the stopped lifecycle (exempt from reminders, evicted after the stop
// grace period, revived by a genuine new user message) and differs only in
// the visible label, so the abnormal stop reason survives until eviction.
func (s *Sheet) MarkRemindFailed(id string, now int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if now <= 0 {
		now = s.nowFn()
	}
	if n, ok := s.index[id]; ok {
		n.EndAt = now
		n.State = StateRemindFailed
	}
}

// Revive clears the stopped/sick suspension for a session, returning it to
// active monitoring. Unlike regular activity, this is only called for a
// genuine new user message, so a stopped session stays stopped despite agent
// wrap-up events forwarded by sibling eyes. It does NOT clear the
// reminder count; that is ResetReminder's job.
func (s *Sheet) Revive(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if n, ok := s.index[id]; ok && (n.State == StateStopped || n.State == StateError || n.State == StateSick || n.State == StateRemindFailed) {
		n.EndAt = 0
		n.State = StateWorking
	}
}

// RewriteState folds a retired state token onto its replacement across every
// session on the sheet. Startup migration: older Center builds wrote "error"
// as the query-failure state, which is now "system_error"; without this a
// restored sheet mirror would carry rows that no current canvas list matches.
// Returns the number of rows rewritten.
func (s *Sheet) RewriteState(from, to string) int {
	if from == "" || to == "" || from == to {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	rewritten := 0
	for _, n := range s.index {
		if n != nil && n.State == from {
			n.State = to
			rewritten++
		}
	}
	return rewritten
}

// ResetReminder clears the reminder counter for a session. This is the
// standalone "reset reminding count" action, separated from Revive: the
// caller decides which events qualify (user message, tool call) instead of
// every activity resetting the episode. The cooldown anchor (LastRemindedAt)
// is deliberately kept: resetting the count restarts the reminder episode,
// but a steady stream of tool calls must not reset the cooldown clock, or a
// quiet session would be re-reminded on every poll.
func (s *Sheet) ResetReminder(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if n, ok := s.index[id]; ok {
		n.ReminderedCount = 0
		s.fireReminderSinkLocked(id, n)
	}
}

// fireReminderSinkLocked invokes the persistence sink with the node's current
// cooldown values. Caller must hold s.mu; the sink may not call into s.
func (s *Sheet) fireReminderSinkLocked(id string, n *Node) {
	if s.reminderSink != nil {
		s.reminderSink(id, n.LastRemindedAt, n.ReminderedCount)
	}
}

// Remove deletes a session and its entire subtree from the sheet.
func (s *Sheet) Remove(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if n, ok := s.index[id]; ok {
		s.removeLocked(n)
	}
}

// removeLocked unlinks n from its parent and drops its entire subtree from the
// index. Caller holds s.mu.
func (s *Sheet) removeLocked(n *Node) {
	s.detachLocked(n)
	var drop func(x *Node)
	drop = func(x *Node) {
		delete(s.index, x.SessionID)
		for _, c := range x.Children {
			drop(c)
		}
		x.Children = nil
	}
	drop(n)
}

// RemoveFinished evicts every node belonging to the given agent whose state is
// finished (stopped, remind-failed, error, deleted, or archived), together
// with its subtree. Live sessions (working / sick / subsession_working) are
// never cleared: they survive the purge and are reattached at the removed
// node's former parent. Pass an empty agent to purge across all agents.
// Returns how many nodes were removed.
func (s *Sheet) RemoveFinished(agent string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	var doomed []string
	var walk func(n *Node)
	walk = func(n *Node) {
		if n == nil {
			return
		}
		if isFinishedState(n) && (agent == "" || n.Agent == agent) {
			doomed = append(doomed, n.SessionID)
		}
		for _, c := range n.Children {
			walk(c)
		}
	}
	for _, r := range s.roots {
		walk(r)
	}
	removed := 0
	for _, id := range doomed {
		n, ok := s.index[id]
		if !ok {
			continue
		}
		s.hoistKeptLocked(n, n.Parent)
		s.removeLocked(n)
		removed++
	}
	return removed
}

// hoistKeptLocked detaches every live (non-finished) subtree found inside n's
// subtree and reattaches it at restoreTo (nil = sheet roots) so dropping n
// does not clear sessions the purge must keep. Caller holds s.mu.
func (s *Sheet) hoistKeptLocked(n *Node, restoreTo *Node) {
	var kept []*Node
	var collect func(x *Node)
	collect = func(x *Node) {
		if !isFinishedState(x) {
			kept = append(kept, x)
			return
		}
		for _, c := range x.Children {
			collect(c)
		}
	}
	for _, c := range n.Children {
		collect(c)
	}
	for _, k := range kept {
		s.detachLocked(k)
		if restoreTo != nil {
			restoreTo.Children = append(restoreTo.Children, k)
			k.Parent = restoreTo
		} else {
			s.roots = append(s.roots, k)
			k.Parent = nil
		}
	}
}

// Len returns the total number of nodes on the sheet.
func (s *Sheet) Len() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return len(s.index)
}

// FileName is the canonical persisted-sheet filename under the state dir.
const FileName = "sheet.json"

// ---------------------------------------------------------------------------
// Persistence (restart-survival): Save writes the node forest to a JSON file,
// LoadInto replaces the current forest from it. The Node struct is the
// persisted schema — Parent is skipped by its json:"-" tag, and derived state
// (Frozen) is recomputed by the load path.
// LoadInto callers must run RecomputeFrozenAttrs afterwards. Atomic write via
// tmp+rename.
// ---------------------------------------------------------------------------

// Save writes the flat forest (every node once, tree links in
// childSessionID, no nesting) to path using an atomic tmp+rename so a crash
// mid-write cannot corrupt the previous file.
func (s *Sheet) Save(path string) error {
	s.mu.RLock()
	defer s.mu.RUnlock()
	data, err := json.Marshal(snapshotFlatLocked(s.roots, ""))
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// LoadInto replaces the current forest with the one persisted at path. A
// missing file is a no-op (first run). Parent pointers and the node index are
// rebuilt; callers should run RecomputeFrozenAttrs afterwards to restore the
// derived Frozen flags.
func (s *Sheet) LoadInto(path string) error {
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	nodes, err := decodeSheetNodes(raw)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.roots = nil
	s.index = make(map[string]*Node, len(nodes))
	for _, n := range nodes {
		if n == nil || n.SessionID == "" {
			continue
		}
		s.index[n.SessionID] = n
	}
	s.attachChildrenLocked(nodes)
	// 历史数据兜底：空 State（曾被空新值写入擦掉）按终结标志推导。
	// 已有非空值不覆盖。旧持久化数据里的 running/subsession_running 迁移到新命名。
	for _, n := range s.index {
		switch n.State {
		case "":
			n.State = deriveStateFromFlags(n)
		case "running":
			n.State = StateWorking
		case "subsession_running":
			n.State = StateSubsessionWorking
		}
	}
	return nil
}

// legacySheetNode mirrors the pre-flat nested format so old sheet.json files
// (each node carrying a nested "children" array) keep loading transparently.
type legacySheetNode struct {
	*Node
	Children []*legacySheetNode `json:"children,omitempty"`
}

// decodeSheetNodes parses the persisted sheet in either the legacy nested
// format or the current flat format (every node once, tree links in
// childSessionID). Legacy input is flattened here on the fly.
func decodeSheetNodes(raw []byte) ([]*Node, error) {
	if bytes.Contains(raw, []byte(`"children":`)) {
		var legacy []*legacySheetNode
		if err := json.Unmarshal(raw, &legacy); err != nil {
			return nil, err
		}
		nodes := make([]*Node, 0, len(legacy))
		var collect func(n *legacySheetNode) *Node
		collect = func(n *legacySheetNode) *Node {
			if n == nil || n.Node == nil {
				return nil
			}
			flat := *n.Node
			flat.Parent = nil
			flat.Children = nil
			ids := make([]string, 0, len(n.Children))
			for _, c := range n.Children {
				if child := collect(c); child != nil {
					ids = append(ids, child.SessionID)
				}
			}
			flat.ChildSessionID = strings.Join(ids, ";")
			nodes = append(nodes, &flat)
			return &flat
		}
		for _, r := range legacy {
			collect(r)
		}
		return nodes, nil
	}
	var nodes []*Node
	if err := json.Unmarshal(raw, &nodes); err != nil {
		return nil, err
	}
	return nodes, nil
}

// deriveStateFromFlags 从终结标志推导缺失的 State：有终结时刻按 stopped 兜底，
// 否则 working。仅用于历史数据兜底（State 曾被空写入擦掉）；正常数据 State
// 总是非空。
func deriveStateFromFlags(n *Node) string {
	if n.EndAt > 0 {
		return StateStopped
	}
	return StateWorking
}

// attachChildrenLocked rebuilds the in-memory parent/child pointer tree from
// the stored hierarchy inputs and stamps the root list. The upward link
// (ParentSessionID) and the downward link (a parent's ChildSessionID) are both
// candidate edges; UpdatedAt arbitrates a conflict — the claim with the newer
// stamp wins, ties go to the upward (self) claim. Cycles are dropped. Caller
// holds s.mu.
func (s *Sheet) attachChildrenLocked(nodes []*Node) {
	type claim struct {
		parent *Node
		stamp  int64
		upward bool
	}
	chosen := make(map[string]claim, len(nodes))
	consider := func(child, parent *Node, stamp int64, upward bool) {
		if child == nil || parent == nil || child == parent || child.SessionID == "" {
			return
		}
		if cur, ok := chosen[child.SessionID]; ok {
			if cur.stamp > stamp || (cur.stamp == stamp && cur.upward) {
				return
			}
		}
		chosen[child.SessionID] = claim{parent: parent, stamp: stamp, upward: upward}
	}
	// Pass 1: upward claims (each node naming its own parent).
	for _, n := range nodes {
		if n == nil || n.SessionID == "" {
			continue
		}
		if p := strings.TrimSpace(n.ParentSessionID); p != "" && p != n.SessionID {
			consider(n, s.index[p], n.UpdatedAt, true)
		}
	}
	// Pass 2: downward claims (a parent listing its children).
	for _, n := range nodes {
		if n == nil || n.SessionID == "" {
			continue
		}
		for _, cid := range strings.Split(n.ChildSessionID, ";") {
			cid = strings.TrimSpace(cid)
			if cid == "" || cid == n.SessionID {
				continue
			}
			consider(s.index[cid], n, n.UpdatedAt, false)
		}
	}
	referenced := make(map[string]bool, len(chosen))
	for _, n := range nodes {
		if n == nil || n.SessionID == "" {
			continue
		}
		cl, ok := chosen[n.SessionID]
		if !ok {
			continue
		}
		if s.attachChildLocked(cl.parent, n) {
			referenced[n.SessionID] = true
		}
	}
	for _, n := range nodes {
		if n != nil && n.SessionID != "" && !referenced[n.SessionID] {
			s.roots = append(s.roots, n)
		}
	}
}

// attachChildLocked links child under parent unless that would create a cycle.
// Caller holds s.mu.
func (s *Sheet) attachChildLocked(parent, child *Node) bool {
	if parent == nil || child == nil || parent == child {
		return false
	}
	for cur := parent; cur != nil; cur = cur.Parent {
		if cur == child {
			return false
		}
	}
	child.Parent = parent
	parent.Children = append(parent.Children, child)
	return true
}

// RemoveAll evicts every node from the sheet.
func (s *Sheet) RemoveAll() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := len(s.index)
	s.roots = nil
	s.index = make(map[string]*Node)
	return n
}

// RemoveAllFor evicts every node belonging to the given agent from the sheet,
// subtree and all — regardless of state. It only removes data, never touching
// session lifecycle state. Pass an empty agent to evict the whole sheet.
func (s *Sheet) RemoveAllFor(agent string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	if agent == "" {
		n := len(s.index)
		s.roots = nil
		s.index = make(map[string]*Node)
		return n
	}
	var doomed []string
	var walk func(n *Node)
	walk = func(n *Node) {
		if n == nil {
			return
		}
		if n.Agent == agent {
			doomed = append(doomed, n.SessionID)
			return
		}
		for _, c := range n.Children {
			walk(c)
		}
	}
	for _, r := range s.roots {
		walk(r)
	}
	removed := 0
	for _, id := range doomed {
		n, ok := s.index[id]
		if !ok {
			continue
		}
		var countSub func(x *Node) int
		countSub = func(x *Node) int {
			n := 1
			for _, c := range x.Children {
				n += countSub(c)
			}
			return n
		}
		removed += countSub(n)
		s.removeLocked(n)
	}
	return removed
}
