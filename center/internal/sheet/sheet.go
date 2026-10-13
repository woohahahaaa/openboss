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

// Lifecycle classes are the canvas-written, name-independent grouping of the
// canvas's state labels: the Go side compares classes, never state spellings,
// so renaming a state on the canvas cannot silently change Center's behaviour.
// Go carries no session-state vocabulary at all — no state name is declared,
// compared or written here; the drawn flow owns every `state` value.
const (
	// StateClassActive = the session is working right now.
	StateClassActive = "active"
	// StateClassWaiting = the session waits on live children.
	StateClassWaiting = "waiting"
	// StateClassTerminal = the session is finished garbage (stopped / failed /
	// deleted / archived …) and is evicted after the terminal grace.
	StateClassTerminal = "terminal"
)

// StateClassValue returns the node's lifecycle class. The stored class is the
// single source of truth: the canvas writes it alongside State (the 1s sweep
// backfills rows whose class is still empty from the canvas's own state lists;
// see the 类别回填 chain). sick/unknown rows have no class (neither live nor
// finished), exactly like before — Go never derives a class from a state name
// any more.
func (n *Node) StateClassValue() string {
	if n == nil {
		return ""
	}
	return strings.TrimSpace(n.StateClass)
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
	// State is the canvas-written lifecycle label shown to the user. Free
	// text: the drawn flow may rename or add labels at will — Go never
	// declares, compares or writes a state name (the class beside it is the
	// only lifecycle value Go acts on).
	State string `json:"state" group:"生命周期" desc:"生命周期状态（由画布写入的显示标签）" kind:"state"`
	// StateClass is the state's canvas-written lifecycle class
	// (active/waiting/terminal) — the name-independent value the Go side
	// compares, so renaming a state on the canvas cannot change behaviour.
	// The canvas writes it alongside State (every state transition is a canvas
	// branch now; the Go-side state writers were deleted) and the 1s sweep
	// backfills rows whose class is still empty from its own state lists —
	// Go never maps a state name to a class.
	StateClass string `json:"stateClass" group:"生命周期" desc:"生命周期分类（active/waiting/terminal，由画布写入）" kind:"text"`
	// StateColor is the display color of the state dot. It is the single
	// source of truth for the color: the canvas node flow writes it and every
	// reader (session sheet, logs) shows this value verbatim — nothing
	// derives a color from State.
	StateColor string `json:"stateColor" group:"生命周期" desc:"状态圆点颜色" kind:"color"`
	// EndAt is the unix-seconds timestamp when the session entered an
	// expiring terminal state (stopped / sick / remind_failed); 0 means not
	// terminal. Terminal nodes are exempt from reminders and are removed
	// after the stop grace period unless new activity revives them. Written
	// by the canvas's terminal write values.
	EndAt int64 `json:"endAt" group:"生命周期" desc:"终结时刻（stopped/sick/remind_failed）" kind:"epoch"`
	// Freezing is the anti-revive countdown (seconds) armed by the canvas when
	// it stops/pauses a session: while it is > 0, agent-side activity (tool
	// calls, text output) must not revive the session. The canvas's 1s sweep
	// decrements it to 0. Go never reads it — the gate is a canvas condition —
	// but it is persisted so the countdown survives a restart.
	Freezing int `json:"freezing" group:"生命周期" desc:"反复活冷冻剩余秒数（0=未冷冻）" kind:"num"`
	// Frozen marks a parent whose own clock is suspended: it has at least one
	// child still in Normal state (working or recently active). Frozen
	// parents are exempt from quiet-clock accumulation and reminder
	// evaluation; their children are processed normally. Written by the
	// canvas (1s sweep 冻结判定 chain: live-classed child or a frozen child
	// propagates up). Serialised so every field reaches the sheet page.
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

// EnsureNodeForHost is the state-neutral activity observer: it only ensures
// the session (and ancestors) exist as sheet nodes and stamps the reporting
// agent/host — it never touches State, StateColor, StateClass, LastValidAt or
// any other managed column. State and clock decisions belong to the canvas
// node flow (entry-1), which runs afterwards and reads the true current state.
// A new node is born with only the activity clock: the lifecycle fields stay
// empty and the canvas stamps them (the 1s sweep writes the canvas's default
// onto a row whose State is still empty).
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
// already stored) is ignored. When parentID is non-empty and its node really
// exists, the node is (re)attached under it with a cycle guard.
//
// A parent is only a parent once it has really reported. When the named parent
// is not on the sheet yet, the child's ParentSessionID is still recorded but
// the child stays exactly where it is — a root, or under its current parent —
// and no placeholder row is created for the parent. Until the parent reports,
// the child counts as a root, which is intended (e.g. progress reminders treat
// it as a main session). The canvas write path calls SetHierarchy on every
// ParentSessionID write and the load-time rebuild re-attaches from the fields,
// so the link is applied as soon as the parent exists and the child's parent
// field is written again.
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
		// The parent has not reported yet: keep the recorded link, leave the
		// child where it is and never materialize a placeholder parent row.
		return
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

// ResetReminder clears the reminder counter for a session. This is the
// standalone "reset reminding count" action, separated from the state
// transitions (revival is the canvas entry-1 chain): the caller decides which
// events qualify (user message, tool call) instead of every activity resetting
// the episode. The cooldown anchor (LastRemindedAt) is deliberately kept:
// resetting the count restarts the reminder episode, but a steady stream of
// tool calls must not reset the cooldown clock, or a quiet session would be
// re-reminded on every poll.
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
// persisted schema — Parent is skipped by its json:"-" tag. Every field,
// including the canvas-written Frozen flag, is restored verbatim; the canvas's
// 1s sweep recomputes Frozen on the next tick. Atomic write via tmp+rename.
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
// rebuilt. Rows are restored verbatim: the load path carries no state-name
// migration (the canvas owns every `state` value and rewrites a row with its
// own write values — the 1s sweep stamps the default onto a stateless row).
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
