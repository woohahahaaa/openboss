// Package debuglog is Center's always-on, file-backed capture of every
// observable action the watchdog takes and every wire interaction between
// EYE and Center. It is the single source of truth for the Debug Console UI
// (see EYE/Debug.md), replacing the former opt-in debug stream and the
// separate file-backed runtime decision log.
//
// Two event classes share one store, distinguishable on every row:
//   - "protocol" — inbound EYE frames, outbound commands, results/receipts,
//     version-gate refusals, debug.info messages, and connection lifecycle.
//     Every payload-derived field is sanitized at the Append boundary so a
//     raw secret can never be retained.
//   - "watchdog" — Center's quiet-window bookkeeping: poll outcomes, reminder
//     enqueues/sends/aborts/failures, progress reminders, evictions, and EYE
//     protocol errors. These events may contain user-message previews and
//     tool output text, so sanitization is intentionally skipped.
//
// Everything here is strictly observational: append is non-blocking with
// respect to the dispatch path, capture cannot be disabled, and Clear just
// resets the buffer plus truncates the backing file.
package debuglog

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Disk + in-memory bounds.
const (
	// MaxEvents caps the in-memory ring fed to live subscribers. Older events
	// past this cap are dropped from memory but remain on disk until the disk
	// cap evicts them.
	MaxEvents = 3000
	// MaxDiskBytes caps the size of the on-disk JSONL file. When an append
	// pushes the file past this, the oldest half is dropped (compaction) so
	// the file stays bounded while preserving recent history.
	MaxDiskBytes = 30 << 20 // 30 MiB
	// compactionFraction is how much of the file is dropped when MaxDiskBytes
	// is exceeded: 0.5 = keep the newest half. Fraction is applied to the
	// line count, so a uniform event size keeps roughly the same byte size.
	compactionFraction = 0.5

	// MaxDetailLen is the rune budget for a sanitized detail string.
	MaxDetailLen = 500
	// maxSubscribers caps how many live WebSocket consumers the log pushes to.
	maxSubscribers = 16
	// subscriberBuf is the per-subscriber channel capacity.
	subscriberBuf = 256
	// subscriberDropLimit is how many times a subscriber may be dropped for
	// being slow before its channel is closed to free the slot.
	subscriberDropLimit = 1024
	// redactInputCap bounds how much input Sanitize applies redaction to, so
	// an oversized payload cannot stall the dispatch path with regex work.
	redactInputCap = 16 << 10 // 16 KiB
	// redactPasses caps the iterative redaction passes.
	redactPasses = 3
)

// Event class values for DebugEvent.Class.
const (
	ClassProtocol = "protocol"
	ClassWatchdog = "watchdog"
)

// Direction values for DebugEvent.Direction (protocol class only).
const (
	DirIn     = "in"     // inbound frame from an EYE connection
	DirOut    = "out"    // Center routed a command to a paired eye
	DirCenter = "center" // Center-side result/receipt/timeout
)

// Kind values for DebugEvent.Kind. The protocol class uses the first five;
// the watchdog class always uses KindWatchdog.
const (
	KindFrame       = "frame"
	KindCommand     = "command"
	KindResult      = "result"
	KindDebugInfo   = "debug_info"
	KindVersionGate = "version_gate"
	KindWatchdog    = "watchdog"
)

// Result values for DebugEvent.Result. ResultNone is the empty string.
const (
	ResultNone     = ""
	ResultSuccess  = "success"
	ResultFailure  = "failure"
	ResultTimeout  = "timeout"
	ResultNotFound = "not_found"
	ResultSkipped  = "skipped"
)

// Decision kinds whose names shadow lifecycle state labels (AppendDecision's
// kind argument), plus the poller's sibling for leaving the waiting class.
// They are Center-internal decision identifiers — never node states: the
// callers decide by stateClass (reminder.go reads StateClassValue, the poller
// records class transitions), so the canvas renaming its states cannot change
// these keys, and watchdogTypeAndResult below never compares a state name.
const (
	DecisionRemindFailed       = "remind_failed"
	DecisionSubsessionWorking  = "subsession_working"
	DecisionSubsessionFinished = "subsession_finished"
)

// DebugEvent is one captured observation. The JSON wire shape is the exact
// contract the debug console web UI consumes; do not rename fields.
type DebugEvent struct {
	ID          int64  `json:"id"`
	TS          int64  `json:"ts"`
	Class       string `json:"class"`     // protocol | watchdog
	Direction   string `json:"direction"` // in | out | center (protocol only)
	Kind        string `json:"kind"`      // frame | command | result | debug_info | version_gate | watchdog
	SessionID   string `json:"sessionID"`
	SessionName string `json:"sessionName,omitempty"` // envelope sessionName (inbound unified frames)
	EyeID       string `json:"eyeID"`
	Agent       string `json:"agent"`
	HostID      string `json:"hostID,omitempty"` // the host the eye registered from (register HostID); Center-derived events may lack it
	Event       string `json:"event"`
	Type        string `json:"type"`   // stable machine-readable semantic event type
	Result      string `json:"result"` // "" | success | failure | timeout | not_found | skipped
	Detail      string `json:"detail"` // semantic description (sanitized for protocol, raw for watchdog)
	// Project is the session's project/workspace key as reported by the eye
	// (the agent's own naming: "project"/"空间"/workspace). NO_PROJECT ("-1")
	// means the host has no project concept for the session. Empty when the
	// capture site could not determine it.
	Project string `json:"project,omitempty"`
	// State snapshot of the session at the moment the event was captured
	// ("working" / "stopped" / "deleted" / …), stamped by SetStateResolver.
	// The session log renders this per entry so the "状态变化" column reflects
	// the state at event time, not the live state at read time. Empty when no
	// resolver is installed → readers fall back to the live sheet state.
	State string `json:"state,omitempty"`
}

// Type values for DebugEvent.Type. Each is a stable, machine-readable
// semantic event type assigned at the capture site (never parsed from a
// payload). For inbound EYE frames the value IS the unified EYE → Center
// event type string (register, user_text_input, agent_tool_call, …). The
// debug console filter consumes this closed set.
const (
	// Inbound protocol frames — the unified EYE → Center event types (17).
	TypeFrameRegister   = "register"
	TypeFrameHeartbeat  = "heartbeat"
	TypeFrameUnregister = "unregister"
	TypeUserTextInput   = "user_text_input"
	TypeUserCommand     = "user_command"
	TypeAgentTextOutput = "agent_text_output"
	TypeAgentToolCall   = "agent_tool_call"
	TypeSessionIdle     = "session_idle"
	TypeSessionAbort    = "session_abort"
	TypeSessionDeleted  = "session_deleted"
	// TypeSessionInfo is the plugin's passive session-info report (title rides
	// the envelope's sessionName on every upload once known).
	TypeSessionInfo      = "session.info"
	TypeToolBoss         = "boss_quiet"
	TypeToolBossStop     = "boss_stop"
	TypeToolBossProgress = "boss_progress"
	TypeAck              = "ack"
	TypeDebugInfo        = "debug"
	TypeError            = "error"

	// Outbound commands / results / diagnostics (Center-side semantics).
	TypeCmdSendMessage  = "cmd.send_message"
	TypeCmdAbort        = "cmd.abort"
	TypeCmdOCSessionGet = "cmd.oc_session_get"
	TypeResultOk        = "result.ok"
	TypeResultError     = "result.error"
	TypeResultTimeout   = "result.timeout"
	TypeResultNotFound  = "result.not_found"
	TypeResultSkipped   = "result.skipped"
	TypeVersionGate     = "version_gate"
	TypeConnOpen        = "conn.open"
	TypeConnClosed      = "conn.closed"
	TypeGateDenial      = "gate.denial"

	// Watchdog class — see AppendDecision below.
	TypeWatchdogPoll     = "watchdog.poll"
	TypeWatchdogEnqueue  = "watchdog.enqueue"
	TypeWatchdogEvict    = "watchdog.evict"
	TypeWatchdogRemind   = "watchdog.remind"
	TypeWatchdogProgress = "watchdog.progress"
	TypeWatchdogError    = "watchdog.error"

	// Center-derived session events (watchdog class) — written by Center
	// business logic so every session-related fact lives in the unified log
	// even when no EYE frame produced it.
	TypeSubsessionWorking  = "session.subsession.working"
	TypeSubsessionFinished = "session.subsession.finished"
	TypeAutoStopped        = "session.auto_stopped"
	TypeTimeoutNoActivity  = "session.timeout_no_activity"
	TypePairedEye          = "session.paired_eye"
	TypeActivityReset      = "session.activity_reset"

	// Node canvas actions (watchdog class) — written by nodelogic nodes via
	// the base.reportToDebugConsole hook so a drawn topology's own decisions are
	// observable in the debug console without going through the wire layer.
	TypeNodeSheetDelete = "node.sheet_delete"
	TypeNodeSheetWrite  = "node.sheet_write"
	TypeNodeBossQuiet   = "node.boss_quiet"
	// A map-reading node received an array packet (mis-wired canvas): it would
	// silently no-op, so the engine surfaces the mismatch instead.
	TypeNodeTypeMismatch = "node.type_mismatch"
	// A promoted parameter's {"$expose":…} link no longer resolves (the owner
	// container dropped or renumbered the entry): the node falls back to the
	// declared default and keeps running — a canvas-wiring warning, not an
	// error.
	TypeNodeExposeDangling = "node.expose_dangling"
)

// KnownType reports whether t is a type this build emits. replayFromDisk
// drops records whose type is not known, which cleans legacy pre-migration
// history out of the persisted log on first load after an upgrade.
func KnownType(t string) bool {
	switch t {
	case TypeFrameRegister, TypeFrameHeartbeat, TypeFrameUnregister,
		TypeUserTextInput, TypeUserCommand, TypeAgentTextOutput, TypeAgentToolCall,
		TypeSessionIdle, TypeSessionAbort, TypeSessionDeleted,
		TypeToolBoss, TypeToolBossStop,
		TypeToolBossProgress, TypeAck, TypeDebugInfo, TypeError, TypeSessionInfo,
		TypeCmdSendMessage, TypeCmdAbort, TypeCmdOCSessionGet,
		TypeResultOk, TypeResultError, TypeResultTimeout, TypeResultNotFound, TypeResultSkipped,
		TypeVersionGate, TypeConnOpen, TypeConnClosed, TypeGateDenial,
		TypeWatchdogPoll, TypeWatchdogEnqueue, TypeWatchdogEvict, TypeWatchdogRemind,
		TypeWatchdogProgress, TypeWatchdogError,
		TypeSubsessionWorking, TypeSubsessionFinished, TypeAutoStopped,
		TypeTimeoutNoActivity, TypePairedEye, TypeActivityReset,
		TypeNodeSheetDelete, TypeNodeSheetWrite, TypeNodeBossQuiet,
		TypeNodeTypeMismatch, TypeNodeExposeDangling:
		return true
	default:
		return false
	}
}

// redactPatterns are applied in order. Pattern 1 redacts the common
// key=value / key: value credential pair (including quoted JSON values, which
// may themselves carry further secrets such as a Bearer token); patterns 2
// and 3 catch a bare Bearer token and a JWT that appear outside a keyed pair.
var redactPatterns = []struct {
	re   *regexp.Regexp
	repl string
}{
	{
		regexp.MustCompile(`(?i)\b((?:authorization|cookie|set-cookie|token|access[-_]?token|refresh[-_]?token|id[-_]?token|api[-_]?key|x[-_]?api[-_]?key|client[-_]?secret|secret|password|passwd|private[-_]?key|session[-_]?key|credential|bearer)\b)\s*["']?\s*[=:]\s*["']?([^,;&"']+)`),
		`${1}=REDACTED`,
	},
	{
		regexp.MustCompile(`(?i)\bbearer\s+[A-Za-z0-9._~+/=-]+`),
		`Bearer REDACTED`,
	},
	{
		regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b`),
		`REDACTED_JWT`,
	},
}

// Sanitize redacts credential/token/cookie/authorization patterns and then
// truncates to MaxDetailLen runes. Redaction runs before truncation so a
// secret straddling the truncation boundary is never exposed. Inputs larger
// than redactInputCap bytes are cut before redaction to bound cost.
func Sanitize(s string) string {
	if s == "" {
		return ""
	}
	if len(s) > redactInputCap {
		s = s[:redactInputCap] + "…[truncated]"
	}
	for pass := 0; pass < redactPasses; pass++ {
		next := s
		for _, r := range redactPatterns {
			next = r.re.ReplaceAllString(next, r.repl)
		}
		if next == s {
			break
		}
		s = next
	}
	return truncateRunes(s, MaxDetailLen)
}

// truncateRunes keeps at most max runes, appending an ellipsis when cut.
func truncateRunes(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max]) + "…"
}

// subscriber is one live WebSocket consumer of the debug stream.
type subscriber struct {
	ch      chan DebugEvent
	dropped int
}

// DecisionRecorder is the watchdog-side hook for recording quiet-window
// decisions into the unified debug log. agent is the caller label (e.g.
// "opencode"); sessionID may be empty for global decisions.
//
// kind is one of: poll, poll_error, enqueue, evict, remind_sent,
// remind_aborted, remind_send_failed, remind_skip, remind_failed,
// progress_remind_sent, error. The kind is mapped to the closed set of
// watchdog Type values inside AppendDecision.
type DecisionRecorder interface {
	AppendDecision(agent, sessionID, kind, text string)
}

// Log is the always-on, file-backed, sanitized debug capture store. A Log
// loaded with New(path) immediately starts accepting events; there is no
// Enable/Disable. All methods are safe for concurrent use.
type Log struct {
	mu     sync.Mutex
	events []DebugEvent
	head   int
	count  int
	nextID int64

	path   string
	writer *bufio.Writer
	file   *os.File
	size   int64

	subsMu  sync.Mutex
	subs    map[int]*subscriber
	nextSub int

	// stateFor resolves the session's sheet-state snapshot at append time so
	// every entry carries the state that was live when the event happened.
	// Installed by SetStateResolver; nil disables state stamping.
	stateFor func(sessionID string) string
}

// New returns a debug log ready to accept events. If path is non-empty and
// writable, events are persisted as JSONL and survive restarts; otherwise the
// log is in-memory only (suitable for tests). A missing or corrupt backing
// file yields an empty store; persistence failures are logged to the returned
// Log's optional errorSink rather than aborting startup.
func New(path string) *Log {
	return newWithErrorSink(path, nil)
}

// NewWithErrorSink is New plus a callback invoked when a persistence failure
// happens (used by the center process to surface the error in its own log).
// Tests pass nil so persistence failures are silent.
func NewWithErrorSink(path string, errorSink func(error)) *Log {
	return newWithErrorSink(path, errorSink)
}

func newWithErrorSink(path string, errorSink func(error)) *Log {
	l := &Log{
		events: make([]DebugEvent, MaxEvents),
		subs:   make(map[int]*subscriber),
		path:   path,
	}
	if path == "" {
		return l
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		reportError(errorSink, fmt.Errorf("debuglog: mkdir %s: %w", filepath.Dir(path), err))
		return l
	}
	if err := l.replayFromDisk(); err != nil {
		reportError(errorSink, fmt.Errorf("debuglog: replay %s: %w", path, err))
		// Recover by truncating any partial/corrupt state and starting fresh.
		_ = os.Remove(path)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		reportError(errorSink, fmt.Errorf("debuglog: open %s: %w", path, err))
		return l
	}
	l.file = f
	l.writer = bufio.NewWriter(f)
	if info, err := f.Stat(); err == nil {
		l.size = info.Size()
	}
	return l
}

func reportError(sink func(error), err error) {
	if sink == nil || err == nil {
		return
	}
	sink(err)
}

// replayFromDisk reads the backing JSONL file line-by-line and rebuilds the
// in-memory ring (newest MaxEvents). It survives malformed lines by skipping
// them so a single bad write never poisons the whole log.
func (l *Log) replayFromDisk() error {
	f, err := os.Open(l.path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 0, 64<<10), 1<<20) // up to 1 MiB per line
	var tmp []DebugEvent
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var e DebugEvent
		if json.Unmarshal(line, &e) != nil {
			continue
		}
		// One-time legacy purge: pre-migration records carry wire types this
		// build never emits (event.active, tool.boss_stop, oc.session, …);
		// they are dropped instead of being migrated (communication-update
		// doc). Records whose type string coincides with a current type
		// (register/heartbeat) are harmless and kept.
		if !KnownType(e.Type) {
			continue
		}
		tmp = append(tmp, e)
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	if len(tmp) > MaxEvents {
		tmp = tmp[len(tmp)-MaxEvents:]
	}
	for _, e := range tmp {
		l.appendToRing(e)
		if e.ID >= l.nextID {
			l.nextID = e.ID
		}
	}
	return nil
}

// appendToRing inserts e into the in-memory ring buffer. Caller must hold
// l.mu or be the initial-replay path (single-threaded).
func (l *Log) appendToRing(e DebugEvent) {
	if l.count < len(l.events) {
		l.events[(l.head+l.count)%len(l.events)] = e
		l.count++
	} else {
		l.events[l.head] = e
		l.head = (l.head + 1) % len(l.events)
	}
}

// SetStateResolver installs the session-state snapshot resolver used to
// stamp DebugEvent.State on every captured event. The resolver is called at
// capture time so each entry carries the state that was live when the event
// happened (the session log's "状态变化" column). Nil-safe and idempotent.
func (l *Log) SetStateResolver(stateFor func(sessionID string) string) {
	l.mu.Lock()
	l.stateFor = stateFor
	l.mu.Unlock()
}

// resolveState returns the state snapshot for a session, or "" when no
// resolver is installed.
func (l *Log) resolveState(sessionID string) string {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.stateFor == nil || sessionID == "" {
		return ""
	}
	return l.stateFor(sessionID)
}

// Append records one protocol-class event. Sanitization is enforced at this
// boundary: every payload-derived field is truncated and Detail is
// redacted+truncated, so a raw secret can never be retained even if the
// caller forgets to pre-sanitize. Broadcast to subscribers is non-blocking;
// a slow subscriber's events are dropped and, past a threshold, that
// subscriber is disconnected.
func (l *Log) Append(e DebugEvent) {
	e.Class = ClassProtocol
	e.SessionID = truncateRunes(e.SessionID, 200)
	e.EyeID = truncateRunes(e.EyeID, 200)
	e.Agent = truncateRunes(e.Agent, 100)
	e.Event = truncateRunes(e.Event, 200)
	e.Type = truncateRunes(e.Type, 64)
	e.Result = truncateRunes(e.Result, 32)
	e.Detail = Sanitize(e.Detail)
	if e.State == "" {
		e.State = l.resolveState(e.SessionID)
	}

	l.commit(e)
}

// AppendDecision records one watchdog-class decision (poll/evict/remind/
// progress/error). Sanitization is intentionally skipped because these
// events legitimately carry user-message previews and tool output text.
// The kind string is mapped to a closed set of watchdog Type values.
func (l *Log) AppendDecision(agent, sessionID, kind, text string) {
	typ, result := watchdogTypeAndResult(kind)
	e := DebugEvent{
		TS:        time.Now().UnixMilli(),
		Class:     ClassWatchdog,
		Kind:      KindWatchdog,
		SessionID: truncateRunes(sessionID, 200),
		Agent:     truncateRunes(agent, 100),
		Event:     truncateRunes(kind, 64),
		Type:      typ,
		Result:    result,
		Detail:    truncateRunes(text, MaxDetailLen),
		State:     l.resolveState(sessionID),
	}
	l.commit(e)
}

// watchdogTypeAndResult maps the legacy runtime decision kind to a closed
// (Type, Result) pair. Unknown kinds collapse to TypeWatchdogError so an
// accidentally misspelled decision still shows up with a recognisable type
// rather than a blank row.
func watchdogTypeAndResult(kind string) (string, string) {
	switch kind {
	case "poll":
		return TypeWatchdogPoll, ResultSuccess
	case "poll_error":
		return TypeWatchdogPoll, ResultFailure
	case "enqueue":
		return TypeWatchdogEnqueue, ""
	case "evict":
		return TypeWatchdogEvict, ""
	case "remind_sent":
		return TypeWatchdogRemind, ResultSuccess
	case "remind_maxed":
		// Reminder budget spent: a deliberate terminal outcome, not a send
		// failure — the result column shows "—".
		return TypeWatchdogRemind, ResultNone
	case "remind_aborted":
		// Historical decision kind (Center used to abort at the cap); kept so
		// pre-change log entries still render as watchdog reminders.
		return TypeWatchdogRemind, ResultFailure
	case "remind_send_failed":
		return TypeWatchdogRemind, ResultFailure
	case "remind_skip":
		return TypeWatchdogRemind, ResultSkipped
	case DecisionRemindFailed:
		return TypeWatchdogRemind, ResultSkipped
	case "progress_remind_sent":
		return TypeWatchdogProgress, ResultSuccess
	case "error":
		return TypeWatchdogError, ResultFailure
	// Center-derived session events (unified log): written by Center business
	// logic where a reminder/poller decision or an app handler produces a
	// session fact without any EYE frame.
	case DecisionSubsessionWorking:
		return TypeSubsessionWorking, ""
	case DecisionSubsessionFinished:
		return TypeSubsessionFinished, ""
	case "auto_stopped":
		return TypeAutoStopped, ""
	case "timeout_no_activity":
		return TypeTimeoutNoActivity, ""
	// The session's quiet/activity clock was reset by a real event (a user
	// message); Detail carries how long the clock had been running.
	case "activity_reset":
		return TypeActivityReset, ResultSuccess
	// Paired-eye lifecycle transitions (activitylog ActionPairedEye*).
	case "paired_eye_claimed":
		return TypePairedEye, ResultSuccess
	case "paired_eye_switched":
		return TypePairedEye, ResultSuccess
	case "paired_eye_unpaired":
		return TypePairedEye, ResultSuccess
	case "paired_eye_disconnect":
		return TypePairedEye, ResultSuccess
	case "paired_eye_disconnect_grace_started":
		return TypePairedEye, ""
	case "paired_eye_reconnect":
		return TypePairedEye, ResultSuccess
	case "paired_eye_disconnect_grace_expired":
		return TypePairedEye, ResultFailure
	case "paired_eye_stale_detected":
		return TypePairedEye, ResultFailure
	case "paired_eye_stale_takeover":
		return TypePairedEye, ResultSuccess
	case "paired_eye_event_replayed":
		return TypePairedEye, ResultSuccess
	case "paired_eye_command_routed":
		return TypePairedEye, ResultSuccess
	case "paired_eye_command_route_failed":
		return TypePairedEye, ResultFailure
	case "paired_eye_hook_claimed":
		return TypePairedEye, ResultSuccess
	case "paired_eye_hook_claim_rejected":
		return TypePairedEye, ResultFailure
	// Node canvas actions (nodelogic nodes reporting their own decisions via
	// base.reportToDebugConsole; result carries the node's success/failure).
	case "node_sheet_delete":
		return TypeNodeSheetDelete, ""
	case "node_sheet_write":
		return TypeNodeSheetWrite, ""
	case "node_boss_quiet":
		return TypeNodeBossQuiet, ""
	case "node_type_mismatch":
		return TypeNodeTypeMismatch, ResultFailure
	case "expose_dangling":
		return TypeNodeExposeDangling, ResultFailure
	default:
		return TypeWatchdogError, ""
	}
}

// commit assigns the next ID, writes the event to the in-memory ring, persists
// to disk, and broadcasts to subscribers — all under the same lock, so the
// on-disk order and the live-stream order always match the ID order. A
// missing/zero timestamp is filled with the current Unix-millisecond time so
// no event can ever surface with a bogus 1970 epoch time (AppendDecision used
// to omit TS, which the UI rendered as 08:00 in UTC+8).
func (l *Log) commit(e DebugEvent) {
	if e.TS <= 0 {
		e.TS = time.Now().UnixMilli()
	}
	l.mu.Lock()
	l.nextID++
	e.ID = l.nextID
	l.appendToRing(e)
	writeErr := l.persistAndFlushLocked(e)
	// Non-blocking per subscriber; id order == broadcast order, so the live
	// stream never delivers an event before an older-id one.
	l.broadcast(e)
	l.mu.Unlock()
	if writeErr != nil {
		l.compactOnError(writeErr)
	}
}

// persistAndFlushLocked marshals, writes, flushes, and (over the disk cap)
// compacts one event. Caller must hold l.mu — the persisted order must equal
// the ID order, which is impossible when concurrent commits persist outside
// the assignment lock (two events could land on disk / on the wire swapped).
func (l *Log) persistAndFlushLocked(e DebugEvent) error {
	if l.path == "" || l.writer == nil || l.file == nil {
		return nil
	}
	line, err := json.Marshal(e)
	if err != nil {
		return err
	}
	line = append(line, '\n')
	if _, err := l.writer.Write(line); err != nil {
		return err
	}
	if err := l.writer.Flush(); err != nil {
		return err
	}
	l.size += int64(len(line))
	if l.size > MaxDiskBytes {
		return l.compactLocked()
	}
	return nil
}

// compactOnError runs after a write failure (which usually means the file is
// gone or unwritable). Drop the writer; the next startup will recover by
// reopening the file.
func (l *Log) compactOnError(_ error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.closeLocked()
}

// compactLocked drops the oldest compactionFraction of lines so the file
// stays bounded while preserving recent history. Caller must hold l.mu.
func (l *Log) compactLocked() error {
	if l.file == nil {
		return nil
	}
	// Close the writer so we can re-open the file fresh after rewrite.
	l.closeLocked()
	tmp := l.path + ".compact"
	in, err := os.Open(l.path)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	defer out.Close()
	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 0, 64<<10), 1<<20)
	var lines []string
	for scanner.Scan() {
		lines = append(lines, scanner.Text())
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	keep := len(lines) - int(float64(len(lines))*compactionFraction)
	if keep < 1 {
		keep = 1
	}
	start := len(lines) - keep
	w := bufio.NewWriter(out)
	for _, line := range lines[start:] {
		if _, err := w.WriteString(line + "\n"); err != nil {
			return err
		}
	}
	if err := w.Flush(); err != nil {
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, l.path); err != nil {
		return err
	}
	info, err := os.Stat(l.path)
	if err != nil {
		return err
	}
	l.size = info.Size()
	f, err := os.OpenFile(l.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	l.file = f
	l.writer = bufio.NewWriter(f)
	return nil
}

// closeLocked closes the writer and file. Caller must hold l.mu.
func (l *Log) closeLocked() {
	if l.writer != nil {
		_ = l.writer.Flush()
		l.writer = nil
	}
	if l.file != nil {
		_ = l.file.Close()
		l.file = nil
	}
}

// Close flushes and closes the backing file. Safe to call multiple times.
func (l *Log) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.writer == nil && l.file == nil {
		return nil
	}
	if l.writer != nil {
		_ = l.writer.Flush()
	}
	var err error
	if l.file != nil {
		err = l.file.Close()
	}
	l.writer = nil
	l.file = nil
	return err
}

// broadcast delivers e to every subscriber with a non-blocking send. A full
// channel counts a drop; past subscriberDropLimit the subscriber's channel is
// closed and it is removed so a stuck client cannot hold a slot forever.
func (l *Log) broadcast(e DebugEvent) {
	l.subsMu.Lock()
	defer l.subsMu.Unlock()
	for id, sub := range l.subs {
		select {
		case sub.ch <- e:
		default:
			sub.dropped++
			if sub.dropped >= subscriberDropLimit {
				close(sub.ch)
				delete(l.subs, id)
			}
		}
	}
}

// List returns a snapshot of the in-memory ring, newest first, capped at
// limit when limit > 0. The returned slice is never nil.
func (l *Log) List(limit int) []DebugEvent {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.count == 0 {
		return []DebugEvent{}
	}
	start := 0
	if limit > 0 && l.count > limit {
		start = l.count - limit
	}
	out := make([]DebugEvent, 0, l.count-start)
	for i := l.count - 1; i >= start; i-- {
		out = append(out, l.events[(l.head+i)%len(l.events)])
	}
	return out
}

// Filter options restrict List. Empty values disable a filter. class is
// "protocol" or "watchdog" (empty = both); agent and sessionID are exact
// matches against DebugEvent.Agent / DebugEvent.SessionID.
type Filter struct {
	Class     string
	Agent     string
	SessionID string
}

// ListFiltered returns the in-memory ring newest-first filtered by f and
// capped at limit when limit > 0.
func (l *Log) ListFiltered(f Filter, limit int) []DebugEvent {
	all := l.List(0)
	out := all[:0]
	for _, e := range all {
		if f.Class != "" && e.Class != f.Class {
			continue
		}
		if f.Agent != "" && e.Agent != f.Agent {
			continue
		}
		if f.SessionID != "" && e.SessionID != f.SessionID {
			continue
		}
		out = append(out, e)
	}
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out
}

// PageFromDisk returns up to limit events older than before (exclusive),
// newest first, read directly from the backing JSONL file so history beyond
// the in-memory ring stays reachable for the debug console's lazy loader.
// before == 0 starts at the newest line. The second return value reports
// whether older events remain. When no backing file is configured
// (in-memory logs, tests) it pages the ring instead. Malformed lines are
// skipped; read errors degrade to whatever was collected.
func (l *Log) PageFromDisk(before int64, limit int) ([]DebugEvent, bool) {
	out := make([]DebugEvent, 0, limit+1)
	collect := func(e DebugEvent) bool {
		if before > 0 && e.ID >= before {
			return false
		}
		out = append(out, e)
		return len(out) > limit
	}

	if l.path == "" {
		for _, e := range l.List(0) {
			if collect(e) {
				break
			}
		}
	} else if err := l.scanBackwards(collect); err != nil {
		return out[:min(len(out), limit)], false
	}
	hasMore := len(out) > limit
	return out[:min(len(out), limit)], hasMore
}

// scanBackwards walks the backing JSONL file from the end, line by line, in
// newest-first order, feeding every parseable event to collect until collect
// reports true. Reading in fixed chunks with a carried partial-line leftover
// keeps memory bounded regardless of file size.
func (l *Log) scanBackwards(collect func(DebugEvent) bool) error {
	f, err := os.Open(l.path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}

	const chunkSize = 64 << 10
	buf := make([]byte, chunkSize)
	var leftover []byte
	pos := info.Size()
	for pos > 0 {
		start := pos - chunkSize
		if start < 0 {
			start = 0
		}
		n, err := f.ReadAt(buf[:pos-start], start)
		if err != nil && err != io.EOF {
			return err
		}
		pos = start
		// leftover holds the earlier bytes of the line whose tail was in the
		// previous (more recent) chunk; append forces a copy away from buf.
		data := append(buf[:n:n], leftover...)
		parts := bytes.Split(data, []byte{'\n'})
		if pos > 0 {
			leftover = append([]byte(nil), parts[0]...)
			parts = parts[1:]
		} else {
			leftover = nil
		}
		for i := len(parts) - 1; i >= 0; i-- {
			line := bytes.TrimSpace(parts[i])
			if len(line) == 0 {
				continue
			}
			var e DebugEvent
			if json.Unmarshal(line, &e) != nil {
				continue
			}
			if collect(e) {
				return nil
			}
		}
	}
	return nil
}

// Clear drops every retained event and truncates the backing file so a
// later List returns empty even across restarts. Disk persistence stays
// active: subsequent Appends start a fresh file.
func (l *Log) Clear() {
	l.mu.Lock()
	l.head = 0
	l.count = 0
	l.size = 0
	if l.writer != nil {
		_ = l.writer.Flush()
	}
	if l.file != nil {
		_ = l.file.Truncate(0)
		_, _ = l.file.Seek(0, io.SeekStart)
	}
	l.mu.Unlock()
}

// Subscribe registers a bounded channel that receives every event committed
// while the subscriber is attached. The returned unsubscribe must be called
// when the consumer is done. When the subscriber limit is reached, nil is
// returned so the caller can reject the connection. The channel is closed by
// the log only when a slow subscriber is dropped.
func (l *Log) Subscribe() (<-chan DebugEvent, func()) {
	l.subsMu.Lock()
	defer l.subsMu.Unlock()
	if len(l.subs) >= maxSubscribers {
		return nil, func() {}
	}
	ch := make(chan DebugEvent, subscriberBuf)
	sub := &subscriber{ch: ch}
	id := l.nextSub
	l.nextSub++
	l.subs[id] = sub
	unsub := func() {
		l.subsMu.Lock()
		if cur, ok := l.subs[id]; ok && cur == sub {
			delete(l.subs, id)
		}
		l.subsMu.Unlock()
	}
	return ch, unsub
}

// Compile-time guard.
var _ = strings.TrimSpace
var _ io.Reader = (*os.File)(nil)
var _ = time.Now
