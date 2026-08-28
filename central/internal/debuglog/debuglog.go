// Package debuglog implements the Central-side debug window subsystem
// (see EYE/Debug.md): an opt-in, bounded, sanitized capture of inbound
// EYE frames and Central-side command/result decisions, plus live
// delivery to WebSocket subscribers.
//
// Everything here is strictly observational. The log never alters business
// handling: append is non-blocking with respect to the dispatch path, capture
// is disabled by default, and while disabled no extra retention or delivery
// happens.
package debuglog

import (
	"regexp"
	"strings"
	"sync"
)

// Bounds of the ring buffer and subscriber delivery.
const (
	// MaxEvents caps how many debug events are retained. Oldest are dropped
	// first (ring buffer).
	MaxEvents = 1000
	// MaxDetailLen is the rune budget for a sanitized detail string.
	MaxDetailLen = 500
	// maxSubscribers caps how many live WebSocket consumers the log pushes to.
	maxSubscribers = 16
	// subscriberBuf is the per-subscriber channel capacity.
	subscriberBuf = 256
	// subscriberDropLimit is how many times a subscriber may be dropped for
	// being slow before it is disconnected (channel closed) to free the slot.
	subscriberDropLimit = 1024
	// redactInputCap bounds how much input Sanitize applies redaction to, so
	// an oversized payload cannot stall the dispatch path with regex work.
	redactInputCap = 16 << 10 // 16 KiB
	// redactPasses caps the iterative redaction passes.
	redactPasses = 3
)

// Direction values for DebugEvent.Direction.
const (
	DirIn      = "in"      // inbound frame from an EYE connection
	DirOut     = "out"     // Central routed a command to a paired eye
	DirCentral = "central" // Central-side result/receipt/timeout
)

// Kind values for DebugEvent.Kind.
const (
	KindFrame       = "frame"        // a raw inbound frame was observed
	KindCommand     = "command"      // Central routed an outbound command
	KindResult      = "result"       // a command's result/receipt/timeout
	KindDebugInfo   = "debug_info"   // an inbound debug.info diagnostic message
	KindVersionGate = "version_gate" // a register frame refused by the identity/version policy
)

// Result values for DebugEvent.Result. ResultNone is the empty string.
const (
	ResultNone     = ""
	ResultSuccess  = "success"
	ResultFailure  = "failure"
	ResultTimeout  = "timeout"
	ResultNotFound = "not_found"
)

// DebugEvent is one captured diagnostic observation. The JSON wire shape is
// the exact contract the debug window web UI consumes; do not rename fields.
type DebugEvent struct {
	ID        int64  `json:"id"`
	TS        int64  `json:"ts"`
	Direction string `json:"direction"` // in | out | central
	Kind      string `json:"kind"`      // frame | command | result | debug_info
	SessionID string `json:"sessionID"`
	EyeID     string `json:"eyeID"`
	Agent     string `json:"agent"`
	Event     string `json:"event"`
	Type      string `json:"type"`   // stable machine-readable semantic event type
	Result    string `json:"result"` // "" | success | failure | timeout | not_found
	Detail    string `json:"detail"` // semantic description, truncated + redacted
}

// Type values for DebugEvent.Type. Each is a stable, machine-readable semantic
// event type assigned at the capture site (never parsed from a payload). The
// debug window filter consumes this closed set; add a constant here when a new
// semantic event is introduced.
const (
	TypeSessionActiveUser   = "session.active.user"
	TypeSessionActiveTool   = "session.active.tool"
	TypeSessionStop         = "session.stop"
	TypeSessionAbort        = "session.abort"
	TypeSessionIdle         = "session.idle"
	TypeSessionDeleted      = "session.deleted"
	TypeSessionCommand      = "session.command"
	TypeSessionInfo         = "session.info"
	TypeSessionNotice       = "session.notice"
	TypeSessionWaitingDecision = "session.waiting_decision"
	TypeFrameHeartbeat      = "frame.heartbeat"
	TypeFrameRegister       = "frame.register"
	TypeFrameUnregister     = "frame.unregister"
	TypeCmdSendMessage      = "cmd.send_message"
	TypeCmdAbort            = "cmd.abort"
	TypeCmdOCSessionGet     = "cmd.oc_session_get"
	TypeResultOk            = "result.ok"
	TypeResultError         = "result.error"
	TypeResultTimeout       = "result.timeout"
	TypeResultNotFound      = "result.not_found"
	TypeResultSkipped       = "result.skipped"
	TypeDebugInfo           = "debug.info"
	TypeVersionGate         = "version_gate"
	TypeToolBoss            = "tool.boss"
	TypeToolBossStop        = "tool.boss_stop"
	TypeConnOpen            = "conn.open"
	TypeConnClosed          = "conn.closed"
)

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

// Log is the opt-in, bounded, sanitized debug capture store. Zero value is
// usable after New; capture is disabled until Enable is called. All methods
// are safe for concurrent use; Append never blocks on subscriber delivery.
type Log struct {
	mu      sync.Mutex
	enabled bool
	events  []DebugEvent // ring buffer of capacity MaxEvents
	head    int          // index of the oldest retained event
	count   int          // number of retained events
	nextID  int64

	subsMu  sync.Mutex
	subs    map[int]*subscriber
	nextSub int
}

// New returns a disabled debug log with MaxEvents retention capacity.
func New() *Log {
	return &Log{
		events: make([]DebugEvent, MaxEvents),
		subs:   make(map[int]*subscriber),
	}
}

// Enable turns on capture: subsequent Appends are retained and delivered.
func (l *Log) Enable() {
	l.mu.Lock()
	l.enabled = true
	l.mu.Unlock()
}

// Disable turns off capture: subsequent Appends are no-ops. Already retained
// events stay readable via List until Clear.
func (l *Log) Disable() {
	l.mu.Lock()
	l.enabled = false
	l.mu.Unlock()
}

// Enabled reports whether capture is currently on.
func (l *Log) Enabled() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.enabled
}

// Append records one event. Sanitization is enforced at this boundary — every
// payload-derived field is truncated and detail is redacted+truncated, so a
// raw secret can never be retained even if a caller forgets to pre-sanitize.
// When capture is disabled Append is a no-op (no retention, no delivery).
// Broadcast to subscribers is non-blocking; a slow subscriber's events are
// dropped and, past a threshold, that subscriber is disconnected.
func (l *Log) Append(e DebugEvent) {
	e.SessionID = truncateRunes(e.SessionID, 200)
	e.EyeID = truncateRunes(e.EyeID, 200)
	e.Agent = truncateRunes(e.Agent, 100)
	e.Event = truncateRunes(e.Event, 200)
	e.Type = truncateRunes(e.Type, 64)
	e.Result = truncateRunes(e.Result, 32)
	e.Detail = Sanitize(e.Detail)

	l.mu.Lock()
	if !l.enabled {
		l.mu.Unlock()
		return
	}
	l.nextID++
	e.ID = l.nextID
	if l.count < len(l.events) {
		l.events[(l.head+l.count)%len(l.events)] = e
		l.count++
	} else {
		l.events[l.head] = e
		l.head = (l.head + 1) % len(l.events)
	}
	l.mu.Unlock()

	l.broadcast(e)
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

// List returns a snapshot of the retained events, newest first, capped at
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

// Clear drops every retained event. The enabled state is preserved.
func (l *Log) Clear() {
	l.mu.Lock()
	l.head = 0
	l.count = 0
	l.mu.Unlock()
}

// Subscribe registers a bounded channel that receives every event delivered
// while capture is enabled. The returned unsubscribe must be called when the
// consumer is done. When the subscriber limit is reached, nil is returned so
// the caller can reject the connection. The channel is closed by the log only
// when a slow subscriber is dropped.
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

// sanitize helpers used by tests and callers.
var _ = strings.TrimSpace
