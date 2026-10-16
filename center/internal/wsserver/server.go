// Package wsserver implements the WOGO Center WebSocket endpoint that Eye
// connects to. Exactly one eye connection is served at a time: when a second
// eye registers, the duplicate is recorded so the app can surface the
// design-mandated error page.
//
// The server also serves request/response correlation for the Center → Eye
// query frames (oc.session.get, oc.status.get, oc.session.list) and the
// 30-second heartbeat lease that reaps a silent connection.
package wsserver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/debuglog"
	"github.com/woohahahaaa/wogo/center/internal/eyeconnect"
	"github.com/woohahahaaa/wogo/center/internal/pluginpolicy"
	"github.com/woohahahaaa/wogo/center/internal/port"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

const (
	// eyePath is the only accepted upgrade path.
	eyePath = "/eye"
	// heartbeatLease is how long a connection may stay silent before it is reaped.
	heartbeatLease = 30 * time.Second
	// leaseTick is how often the reaper checks the lease.
	leaseTick = 5 * time.Second
	// writeTimeout bounds a single frame write.
	writeTimeout = 10 * time.Second
	// shutdownTimeout bounds the graceful HTTP shutdown.
	shutdownTimeout = 5 * time.Second
)

// ErrNoPairedEye is returned when an operation needs an eye but none is connected.
var ErrNoPairedEye = errors.New("wsserver: no eye connected")

var errRequestSend = errors.New("wsserver: request send failed")

// Config carries the listen port and the event callbacks the app installs.
// Every callback is optional; nil callbacks are skipped.
type Config struct {
	// Port is the TCP port to listen on; 0 allocates a free loopback port.
	Port int
	// BindHost is the address to bind. Empty means every interface
	// (0.0.0.0, the default: LAN and reverse-proxy reachable); a concrete
	// IP such as "127.0.0.1" pins the bind address. Ignored when ListenAddr
	// is set.
	BindHost string
	// ListenAddr, when non-empty, overrides Port: the server binds this full
	// "host:port" address (e.g. "0.0.0.0:28003") instead of a loopback port.
	// This lets the app expose the web front-end and /api beyond localhost.
	ListenAddr string
	// StateDir is the OpenBoss state directory (~/.openboss in production).
	// When set, the session→agent attribution table is persisted here so
	// agent-attribution routing survives a Center restart; empty disables
	// persistence (tests and ephemeral servers).
	StateDir string
	// OnRegister fires after an eye completes registration.
	OnRegister func(protocol.RegisterPayload)
	// OnUnregister fires when an eye explicitly unregisters.
	OnUnregister func(protocol.UnregisterPayload)
	// OnActive fires for every observed session activity event. The second
	// argument is the agent software name of the reporting eye; the third is
	// the host that eye registered from ("" when the eye never registered).
	OnActive func(protocol.ActivePayload, string, protocol.HostID)
	// OnAbort fires when Eye observes a native session interruption.
	OnAbort func(protocol.AbortEventPayload)
	// OnIdle fires when Eye observes a completed session run waiting for input.
	OnIdle func(protocol.IdleEventPayload)
	// OnDeleted fires when Eye observes that the Agent deleted a session.
	OnDeleted func(protocol.DeletedEventPayload)
	// OnCommand fires for user-typed slash-command invocations.
	OnCommand func(protocol.CommandPayload)
	// OnSessionInfo fires when the eye reports a session's title (the unified
	// envelope's sessionName). Unlike stateful events it is accepted from any
	// connected eye: a name is a fact about the session, not about the process
	// being monitored.
	OnSessionInfo func(protocol.SessionInfoPayload)
	// OnBoss fires when the boss custom tool sets a quiet threshold.
	OnBoss func(protocol.BossToolPayload)
	// OnBossStop fires when the boss_stop custom tool is invoked.
	OnBossStop func(protocol.BossStopToolPayload)
	// OnBossProgress fires when the boss_progress custom tool reports the
	// agent's own progress estimate (percent + remaining seconds).
	OnBossProgress func(protocol.BossProgressToolPayload)
	// OnInboundFrame fires for EVERY inbound unified envelope at the very top
	// of dispatch, before any selection gate or business handling — the same
	// vantage point as debug capture. It lets the app record "Center received
	// this event" for the activity log even when a later gate
	// (e.g. isSelectedConn) drops the frame's business handling.
	OnInboundFrame func(env protocol.EventEnvelope)
	// Logger receives structured operational messages (selection-gate
	// denials, pair arbitrations, etc.). Optional; a no-op default is used
	// when nil so tests and embedded callers don't need to wire one.
	Logger func(format string, args ...interface{})
	// OnError fires for error frames reported by the eye. SessionID is the
	// Center-side session the failing command was scoped to, taken from the
	// pending request when one exists (SendToPairedEyeRequest / SendToSession
	// fill it in); empty when no pending request matched. Listeners should
	// prefer SessionID over ErrorPayload.Context — the Context field is a
	// free-form capability description from the eye, not a session id, and
	// must not be used as one.
	OnError func(sessionID string, p protocol.ErrorPayload)
	// OnMessageReceipt fires when Center receives a SendMessageAck from an
	// eye, confirming it actually injected a send.message frame, attributed
	// by taskID + type.
	OnMessageReceipt func(sessionID, taskID, messageType, eyeInstanceID string)
	// OnAbortReceipt fires when Center receives an AbortAck from an eye,
	// confirming it actually executed the abort. Same non-deduping contract as
	// OnRemindReceipt.
	OnAbortReceipt func(sessionID, requestID, eyeInstanceID string)
	// OnAgentMdSetAck fires when Center receives an agent.md.set.ack from an
	// eye, confirming it wrote (or refused) the AGENTS.md fingerprint block.
	OnAgentMdSetAck func(agent string, p protocol.AgentMdSetAckPayload)
	// OnAgentMdCheckAck fires when Center receives an agent.md.check.ack from
	// an eye, reporting the fingerprint block state. The agent attribute lets
	// Center attribute the state without relying on the eye instance id.
	OnAgentMdCheckAck func(agent string, p protocol.AgentMdCheckAckPayload)
	// OnDuplicate fires when a second eye of the same agent registers.
	OnDuplicate func(previous, incoming protocol.RegisterPayload)
	// OnDisconnect fires when an eye connection is torn down.
	OnDisconnect             func()
	SessionEyePairTimeoutSec int
	EyeIdleEvictionSec       int
	OnPairedEyeActivity      func(PairedEyeActivity)
	// PairingEnabled reports whether session↔eye pairing is in force for an
	// agent at runtime (supported host + at least one compatible eye). When
	// nil, pairing is enabled for every agent (legacy behaviour). When it
	// returns false for an agent, Center does not record/claim session↔eye
	// pairings for that agent: dispatch still processes the event, routing
	// falls back to the session's attributed agent, and the UI hides pairing
	// details. Hosts that cannot pair at all (chatgpt, see
	// eyeconnect.TypeForAgent) never pair regardless of this flag.
	PairingEnabled func(agent string) bool

	// Attribution resolves a session's attributed agent, used when the in-memory
	// attribution table has no entry (e.g. a session restored from the persisted
	// sheet after a Center restart). It returns ok=false when the session is
	// unknown. Nil skips the lookup.
	Attribution func(sessionID string) (agent string, ok bool)

	// OnSessionEye records the eye that reported a session-scoped frame (the
	// envelope's eyeID). Center stores it on the Session Sheet so later polls
	// and commands can be routed to exactly that eye. Nil skips the callback.
	OnSessionEye func(sessionID, eyeID string)

	// SessionEye resolves a session's recorded owner eye ("" when unknown). It
	// is the authoritative routing key for session-scoped requests: the owner
	// is asked first, and only the owner's "session not found" is trusted.
	// Nil means no recorded owner is available.
	SessionEye func(sessionID string) string

	// DebugLog, when non-nil, receives opt-in debug observations (EYE/Debug.md):
	// inbound EYE frames, outbound command routing, and command
	// results/receipts/timeouts. The log's Append is non-blocking and capture
	// is disabled by default, so business handling is never changed or
	// deferred.
	DebugLog *debuglog.Log

	// Policy is the sealed plugin identity/version compatibility policy
	// (pluginpolicy). When non-nil every register frame is checked after the
	// auth gate: the payload name must exactly equal policy.Name and its
	// version must not be below policy.MinCompatible; a mismatch is refused
	// with an "identity.mismatch" or "version.gate" error frame and
	// the connection is closed before it ever becomes active. Nil disables the
	// check, keeping unconfigured servers and existing tests byte-for-byte
	// compatible.
	Policy *pluginpolicy.Policy

	// StaticHandler, when non-nil, serves the built PWA frontend (the
	// embedded web/dist) as a catch-all on the mux for any path not
	// matched by /api/* or /eye. nil = no static serving (dev mode).
	StaticHandler http.Handler
}

type PairedEyeActivity struct {
	SessionID string
	Action    string
	Result    string
	Detail    string
	PairedEye activitylog.PairedEyeSnapshot
}

// conn is a single live eye connection.
type conn struct {
	ws    *websocket.Conn
	name  string
	agent string // agent software name from the register payload

	register *protocol.RegisterPayload
	location string

	mu            sync.Mutex
	lastHeartbeat time.Time
	closed        bool
}

type observedEvent struct {
	conn       *conn
	sequence   uint64
	observedAt time.Time
	kind       string
	active     protocol.ActivePayload
	abort      protocol.AbortEventPayload
	idle       protocol.IdleEventPayload
	deleted    protocol.DeletedEventPayload
	command    protocol.CommandPayload
	boss       protocol.BossToolPayload
	bossStop   protocol.BossStopToolPayload
}

type pairedEyeState struct {
	pairedEye           *conn
	pairedEyeObservedAt time.Time
	disconnectedAt      time.Time
	latestByEye         map[*conn]observedEvent
	firstSeenByEye      map[*conn]time.Time
}

// touch records heartbeat (or any traffic) activity.
func (c *conn) touch() {
	c.mu.Lock()
	c.lastHeartbeat = time.Now()
	c.mu.Unlock()
}

// expired reports whether the heartbeat lease has run out.
func (c *conn) expired(now time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return now.Sub(c.lastHeartbeat) > heartbeatLease
}

// send writes one frame; concurrent callers are serialised.
func (c *conn) send(env protocol.Envelope) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return ErrNoPairedEye
	}
	if err := c.ws.SetWriteDeadline(time.Now().Add(writeTimeout)); err != nil {
		return fmt.Errorf("wsserver: set write deadline: %w", err)
	}
	if err := c.ws.WriteJSON(env); err != nil {
		return fmt.Errorf("wsserver: write frame %s: %w", env.Type, err)
	}
	return nil
}

// sendUnified writes one unified EYE → Center envelope back to the eye. The
// EYE's transport accepts the new format only for `ack` responses to its own
// requests (matching detail.requestID); Center itself never sends commands in
// this shape — only receipts like the boss_stop ack.
func (c *conn) sendUnified(env protocol.EventEnvelope) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return ErrNoPairedEye
	}
	if err := c.ws.SetWriteDeadline(time.Now().Add(writeTimeout)); err != nil {
		return fmt.Errorf("wsserver: set write deadline: %w", err)
	}
	if err := c.ws.WriteJSON(env); err != nil {
		return fmt.Errorf("wsserver: write unified event %s: %w", env.Event.Type, err)
	}
	return nil
}

// close tears the socket down; safe to call more than once.
func (c *conn) close() error {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	c.closed = true
	c.mu.Unlock()
	return c.ws.Close()
}

// Server is the WOGO Center WebSocket endpoint.
type Server struct {
	cfg      Config
	upgrader websocket.Upgrader

	mu       sync.RWMutex
	active   map[string][]*conn // agent name -> its eye connections (one per workspace)
	dupCount int
	// selectedProcess holds the agent process PID (the eye PID, since
	// eyes run in-process inside the agent) that the poller and other
	// subsystems should target, keyed by agent. 0 means no selection.
	selectedProcess map[string]int
	// selectedIdentity holds the stable EyeInstanceID the user picked.
	// Set together with selectedProcess by SelectProcess*, used by
	// isSelectedConn as the primary match so plugins without a meaningful
	// PID (workbuddy Electron helpers, future plugins) can still be
	// pinned. Empty string means "no identity selection". A non-empty
	// value here passes the gate independently of selectedProcess.
	selectedIdentity map[string]string
	pending          map[string]pendingRequest
	boundPrt         int

	// pairedEyeMu guards sessionPairedEye: sessionID -> the eye connection that
	// last reported activity for that session. Reminders/aborts are routed to
	// that single eye so a multi-workspace process does not inject one
	// reminder N times (every workspace eye shares the same session store).
	pairedEyeMu      sync.Mutex
	sessionPairedEye map[string]*conn
	// sessionDir records the workspace directory each session belongs to (from
	// the latest event frame), so a reminder can be routed to the exact eye
	// that serves the session even when no paired eye connection is currently known.
	sessionDir map[string]string
	// sessionAgent records the agent that reported each session (from eye
	// events or agent-native hooks), so frames can fall back to that agent's
	// eyes when no paired eye or directory route exists.
	sessionAgent map[string]string
	// sessionAgentPersisted mirrors sessionAgent up to what has been flushed
	// to SessionAgentPath, so persistence only runs on new/changed attribution.
	sessionAgentPersisted map[string]string
	// stateDir is the persistence root ("" disables sessionAgent persistence).
	stateDir        string
	pairedEyeStates map[string]*pairedEyeState
	observationSeq  uint64
	now             func() time.Time
	// sleep pauses between owner-eye lookup retries (the 1s × 5 wait before the
	// same-process fallback). time.Sleep in production; tests replace it so the
	// policy runs instantly.
	sleep func(time.Duration)
	// sessionEyeFallback marks sessions whose Session Sheet eyeID was written by
	// the same-process fallback rather than by a real report, so that fallback
	// eye's "session not found" answer is never trusted as authoritative.
	sessionEyeFallback map[string]bool

	// projectResolver looks up the agent-reported project for a session
	// (from the sheet), used to stamp DebugEvent.Project. nil falls back
	// to sessionDir.
	projectResolver func(sessionID string) string

	// httpRoutes are extra HTTP handlers (e.g. the TUI-client /api routes)
	// registered via RegisterHandler before Run. Served on the same listener
	// as the eye WebSocket endpoint.
	httpRoutes []httpRoute

	// staticHandler, when non-nil, serves the built PWA frontend as a
	// catch-all for any path not matched by /api/* or /eye. Set by
	// runServer when the center binary embeds web/dist.
	staticHandler http.Handler
}

type pendingRequest struct {
	ch   chan protocol.Envelope
	conn *conn
	// sessionID is the Center-side session the request was scoped to (the
	// value passed into SendToPairedEyeRequest / SendToSession). When an
	// error frame resolves a pending request, the dispatch handler uses this
	// as the sessionID for captureResult / activity-log records; the
	// ErrorPayload.Context field is a free-form capability description that
	// is not a valid sessionID and would otherwise attribute the failure to
	// a non-existent session.
	sessionID string
	// taskType is the diagnostic command name (commandEventName of the
	// outbound frame, e.g. "send.abort"). Error replies echo the request id,
	// and the dispatch uses this to name the failed command in the
	// activity-log detail so the session view can show what broke.
	taskType string
}

// httpRoute is one extra HTTP handler registered on the server's mux.
type httpRoute struct {
	pattern string
	handler http.HandlerFunc
}

// StaticHandler, when set, serves non-API static assets (the PWA web UI)
// as a catch-all on the mux. It lets the center binary serve the built
// frontend directly without Vite or a separate web server. nil = no static
// serving (dev mode, Vite handles the frontend).
type StaticHandler http.Handler

// New constructs a Server from cfg. Call Run to bind and serve.
func New(cfg Config) *Server {
	if cfg.SessionEyePairTimeoutSec == 0 {
		cfg.SessionEyePairTimeoutSec = 60
	}
	if cfg.EyeIdleEvictionSec == 0 {
		cfg.EyeIdleEvictionSec = 60
	}
	loadedAgents := loadSessionAgents(cfg.StateDir)
	return &Server{
		cfg:           cfg,
		stateDir:      cfg.StateDir,
		staticHandler: cfg.StaticHandler,
		upgrader: websocket.Upgrader{
			CheckOrigin: func(*http.Request) bool { return true },
		},
		active:                make(map[string][]*conn),
		selectedProcess:       make(map[string]int),
		selectedIdentity:      make(map[string]string),
		pending:               make(map[string]pendingRequest),
		sessionPairedEye:      make(map[string]*conn),
		sessionDir:            make(map[string]string),
		sessionAgent:          loadedAgents,
		sessionAgentPersisted: cloneStringMap(loadedAgents),
		pairedEyeStates:       make(map[string]*pairedEyeState),
		sessionEyeFallback:    make(map[string]bool),
		boundPrt:              cfg.Port,
		now:                   time.Now,
	}
}

// cloneStringMap returns a shallow copy of a string map (nil-safe).
func cloneStringMap(m map[string]string) map[string]string {
	out := make(map[string]string, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

// sessionAgentsFile returns the persistence path under the state dir, or ""
// when persistence is disabled.
func (s *Server) sessionAgentsFile() string {
	if s.stateDir == "" {
		return ""
	}
	return filepath.Join(s.stateDir, "session-agents.json")
}

// loadSessionAgents restores the session→agent attribution table from disk
// (if StateDir was configured). Called once during New.
func loadSessionAgents(stateDir string) map[string]string {
	out := make(map[string]string)
	if stateDir == "" {
		return out
	}
	raw, err := os.ReadFile(filepath.Join(stateDir, "session-agents.json"))
	if err != nil {
		return out
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return make(map[string]string)
	}
	return out
}

// persistSessionAgentsLocked flushes the attribution table to disk and marks
// it persisted. Caller must hold pairedEyeMu. No-op when persistence is
// disabled (StateDir empty) or the table is empty.
func (s *Server) persistSessionAgentsLocked() {
	path := s.sessionAgentsFile()
	if path == "" || len(s.sessionAgent) == 0 {
		return
	}
	data, err := json.MarshalIndent(s.sessionAgent, "", "  ")
	if err != nil {
		return
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err == nil {
		_ = os.Rename(tmp, path)
	}
	for k, v := range s.sessionAgent {
		s.sessionAgentPersisted[k] = v
	}
}

// setSessionAgentLocked records agent attribution for a session, persisting
// to disk only when the value is new or changed (avoids a write per activity
// event). Caller must hold pairedEyeMu.
func (s *Server) setSessionAgentLocked(sessionID, agent string) {
	if sessionID == "" || agent == "" {
		return
	}
	if s.sessionAgent[sessionID] == agent && s.sessionAgentPersisted[sessionID] == agent {
		return
	}
	s.sessionAgent[sessionID] = agent
	s.persistSessionAgentsLocked()
}

// RegisterHandler adds an HTTP handler (e.g. a TUI-client API route) to the
// server's mux. Must be called before Run.
func (s *Server) RegisterHandler(pattern string, h http.HandlerFunc) {
	s.httpRoutes = append(s.httpRoutes, httpRoute{pattern: pattern, handler: h})
}

// Handler returns the HTTP handler used by Run. It is useful to embed the
// server in an existing listener and to exercise registered HTTP routes.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc(eyePath, s.handleEye)
	for _, route := range s.httpRoutes {
		mux.HandleFunc(route.pattern, route.handler)
	}
	// Catch-all: serve the embedded PWA frontend for any non-API path.
	if s.staticHandler != nil {
		mux.Handle("/", s.staticHandler)
	}
	return withCORS(mux)
}

// Run binds the listener and serves until ctx is cancelled.
func (s *Server) Run(ctx context.Context) error {
	ln, err := s.listen()
	if err != nil {
		return err
	}

	s.mu.Lock()
	if addr, ok := ln.Addr().(*net.TCPAddr); ok {
		s.boundPrt = addr.Port
	}
	s.mu.Unlock()

	srv := &http.Server{
		Handler:           s.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() { errCh <- srv.Serve(ln) }()

	go s.reapExpired(ctx)

	select {
	case <-ctx.Done():
		shutCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
		defer cancel()
		if err := srv.Shutdown(shutCtx); err != nil {
			return fmt.Errorf("wsserver: shutdown: %w", err)
		}
		s.dropAll("server stopping")
		return ctx.Err()
	case err := <-errCh:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return fmt.Errorf("wsserver: serve: %w", err)
	}
}

// listen binds cfg.Port on cfg.BindHost, or cfg.ListenAddr when set, or a
// dynamic free port on cfg.BindHost when Port is zero.
func (s *Server) listen() (net.Listener, error) {
	if s.cfg.ListenAddr != "" {
		return net.Listen("tcp", s.cfg.ListenAddr)
	}
	if s.cfg.Port > 0 {
		return port.Listen(s.cfg.BindHost, s.cfg.Port)
	}
	return port.AllocateListener(s.cfg.BindHost)
}

// Addr returns the bound TCP port, or the configured port before Run.
func (s *Server) Addr() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.boundPrt
}

// IsConnected reports whether at least one eye is currently registered.
func (s *Server) IsConnected() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return len(s.active) > 0
}

// Eyes returns the agent names of the currently connected eyes.
func (s *Server) Eyes() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]string, 0, len(s.active))
	for agent := range s.active {
		out = append(out, agent)
	}
	return out
}

// AgentAbilities returns the deduped abilities announced by the connected
// eyes of a single agent (the EYE plugin's `abilities` array, sent in the
// register payload). The web panel reads it to decide which sub-functions the
// agent's plugin genuinely supports: an announced "send.message" / "oc.abort"
// marks the corresponding capability as available; absent means unsupported.
func (s *Server) AgentAbilities(agent string) []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	seen := make(map[string]bool)
	var out []string
	for _, c := range s.active[agent] {
		if c.register == nil {
			continue
		}
		for _, a := range c.register.Abilities {
			if a == "" || seen[a] {
				continue
			}
			seen[a] = true
			out = append(out, a)
		}
	}
	return out
}

// IsAgentConnected reports whether at least one eye of the given agent is
// currently registered.
func (s *Server) IsAgentConnected(agent string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for range s.active[agent] {
		return true
	}
	return false
}

// SystemToolNames returns the deduped "tools.*" names (without the "tools."
// prefix) declared across all connected eyes' abilities — the real tool names
// the agents can call. Since the tools merged into one unified `boss` tool,
// that is normally just "boss". Used to drive the UI's boss-tool tag
// recognition, so renaming the tool in the plugin code propagates everywhere
// without a hardcoded string. Falls back to ["boss"] when nothing is
// connected yet.
func (s *Server) SystemToolNames() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	seen := make(map[string]bool)
	var out []string
	for _, list := range s.active {
		for _, c := range list {
			if c.register == nil {
				continue
			}
			for _, a := range c.register.Abilities {
				name, ok := strings.CutPrefix(a, "tools.")
				if !ok || name == "" || seen[name] {
					continue
				}
				seen[name] = true
				out = append(out, name)
			}
		}
	}
	if len(out) == 0 {
		return []string{"boss"}
	}
	return out
}

// EyeSummary holds the TUI-renderable info for one eye connection.
type EyeSummary struct {
	Agent         string                `json:"agent"`
	EyeID         string                `json:"eyeID"`
	HostID        string                `json:"hostID"`
	GroupID       string                `json:"groupID"`
	GroupingMode  protocol.GroupingMode `json:"groupingMode"`
	PID           int                   `json:"pid"`
	ParentPID     int                   `json:"parentPID"`
	Project       string                `json:"project"`
	Directory     string                `json:"directory"`
	Version       string                `json:"version"`
	StartedAtMs   int64                 `json:"startedAtMs"`
	Location      string                `json:"location"`
	LocationLabel string                `json:"locationLabel"`
}

// EyeSessionSummary is one connected eye together with the sessions Center
// currently routes through it. A non-empty SessionIDs slice means this eye is
// active in the product sense: it is serving at least one real session.
type EyeSessionSummary struct {
	Eye                EyeSummary `json:"eye"`
	SessionIDs         []string   `json:"sessionIDs"`
	PairedSessionIDs   []string   `json:"pairedSessionIDs"`
	ObservedSessionIDs []string   `json:"observedSessionIDs"`
	AdminSessionIDs    []string   `json:"adminSessionIDs"`
	FirstSeenAt        time.Time  `json:"firstSeenAt"`
	LastSeenAt         time.Time  `json:"lastSeenAt"`
	IsPaired           bool       `json:"isPaired"`
	FirstObservedAt    int64      `json:"firstObservedAt"`
	LastObservedAt     int64      `json:"lastObservedAt"`
	HasCurrentPair     bool       `json:"hasCurrentPair"`
}

// ProcessSummary holds the TUI-renderable info for one agent process: the
// agent process PID (process.pid of the eye, which runs in-process inside
// the agent) shared by one or more workspace eyes. Version is the eye
// version reported by the process's eyes (first non-empty); different
// processes of the same agent may run different eye versions.
type ProcessSummary struct {
	Agent        string                `json:"agent"`
	PID          int                   `json:"pid"`
	ParentPID    int                   `json:"parentPID,omitempty"`
	HostID       string                `json:"hostID"`
	GroupID      string                `json:"groupID"`
	GroupingMode protocol.GroupingMode `json:"groupingMode"`
	EyeCount     int                   `json:"eyeCount"`
	StartedAtMs  int64                 `json:"startedAtMs"`
	Version      string                `json:"version"`
	// Local reports whether the PID is a live process on this host. Eyes
	// connecting from another machine (ListenAddr beyond loopback) report a
	// PID that does not exist locally.
	Local         bool   `json:"local"`
	Location      string `json:"location"`
	LocationLabel string `json:"locationLabel"`
}

// RuntimeGroupSummary identifies one independently selectable agent runtime.
type RuntimeGroupSummary struct {
	HostID       string                `json:"hostID"`
	GroupID      string                `json:"groupID"`
	GroupingMode protocol.GroupingMode `json:"groupingMode"`
	SelectedPID  int                   `json:"selectedPID,omitempty"`
}

// isLocalProcess probes whether pid belongs to a live process on this host.
// The actual probe is platform-specific (see proc_unix.go / proc_windows.go).
func isLocalProcess(pid int) bool {
	if pid <= 0 {
		return false
	}
	return isLocalProcessPlatform(pid)
}

// ActiveProcesses returns the distinct agent processes (eye PIDs) for the
// agent, sorted by PID descending (newest first). Each entry carries how many
// workspace eyes it hosts.
func (s *Server) ActiveProcesses(agent string) []ProcessSummary {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return processListLocked(s.active[agent], agent)
}

// ActiveRuntimeGroups returns each independently selectable runtime for agent.
func (s *Server) ActiveRuntimeGroups(agent string) []RuntimeGroupSummary {
	s.mu.RLock()
	defer s.mu.RUnlock()
	groups := make(map[string]RuntimeGroupSummary)
	for _, c := range s.active[agent] {
		if c.register == nil {
			continue
		}
		groupID := connectionGroupID(c)
		selectedPID := s.selectedProcess[selectionKey(agent, groupID)]
		if groupingMode(c) == protocol.GroupingModeByHost {
			selectedPID = 0
		}
		groups[groupID] = RuntimeGroupSummary{
			HostID:       string(c.register.HostID),
			GroupID:      groupID,
			GroupingMode: groupingMode(c),
			SelectedPID:  selectedPID,
		}
	}
	out := make([]RuntimeGroupSummary, 0, len(groups))
	for _, group := range groups {
		out = append(out, group)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].GroupID < out[j].GroupID })
	return out
}

// processListLocked groups the connections of one agent by eye PID (the
// agent process itself, since eyes run in-process). Caller holds s.mu
// (read).
func processListLocked(list []*conn, agent string) []ProcessSummary {
	byPID := make(map[string]ProcessSummary)
	for _, c := range list {
		if c.register == nil {
			continue
		}
		pp := int(c.register.EyeProcessId)
		if pp <= 0 {
			// No eye PID reported; fall back to the parent PID so the
			// process still shows up in the picker.
			pp = int(c.register.ParentProcessId)
		}
		location := normalizeLocation(c.location)
		groupID := connectionGroupID(c)
		mode := groupingMode(c)
		key := groupID
		if mode == protocol.GroupingModeByProcess {
			key = fmt.Sprintf("%s\x00%d", groupID, pp)
		}
		ps := byPID[key]
		ps.Agent = agent
		if mode == protocol.GroupingModeByProcess {
			ps.PID = pp
		} else if mode == protocol.GroupingModeByHost {
			// by_host eyes now report their process identity too: expose it
			// so the UI can show real PIDs and per-process actions instead
			// of a meaningless 0. Selection stays group-scoped (by_host
			// semantics unchanged) — this is display/observability only.
			if ps.PID == 0 {
				ps.PID = pp
			}
			if ps.ParentPID == 0 {
				ps.ParentPID = int(c.register.ParentProcessId)
			}
			ps.Local = isLocalProcess(pp)
		}
		ps.HostID = string(c.register.HostID)
		ps.GroupID = groupID
		ps.GroupingMode = mode
		ps.EyeCount++
		ps.Local = mode == protocol.GroupingModeByProcess && isLocalProcess(pp) ||
			mode == protocol.GroupingModeByHost && ps.Local
		ps.Location = location
		ps.LocationLabel = locationLabel(c.location)
		if c.register.StartedAtUnixMs > ps.StartedAtMs {
			ps.StartedAtMs = c.register.StartedAtUnixMs
		}
		if ps.Version == "" {
			ps.Version = c.register.Version
		}
		byPID[key] = ps
	}
	out := make([]ProcessSummary, 0, len(byPID))
	for _, ps := range byPID {
		out = append(out, ps)
	}
	for i := 0; i < len(out); i++ {
		for j := i + 1; j < len(out); j++ {
			if out[j].PID > out[i].PID {
				out[i], out[j] = out[j], out[i]
			}
		}
	}
	return out
}

// ActiveEyes returns every connected eye across all agents, order by
// agent then pid descending (newest first).
func (s *Server) ActiveEyes() []EyeSummary {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var out []EyeSummary
	for agent, list := range s.active {
		for _, c := range list {
			if c.register == nil {
				continue
			}
			out = append(out, EyeSummary{
				Agent:         agent,
				EyeID:         summaryEyeID(c.register),
				HostID:        string(c.register.HostID),
				GroupID:       connectionGroupID(c),
				GroupingMode:  groupingMode(c),
				PID:           int(c.register.EyeProcessId),
				ParentPID:     int(c.register.ParentProcessId),
				Project:       c.register.Project,
				Directory:     c.register.Directory,
				Version:       c.register.Version,
				StartedAtMs:   c.register.StartedAtUnixMs,
				Location:      normalizeLocation(c.location),
				LocationLabel: locationLabel(c.location),
			})
		}
	}
	// Sort by pid descending (newest first).
	for i := 0; i < len(out); i++ {
		for j := i + 1; j < len(out); j++ {
			if out[j].PID > out[i].PID {
				out[i], out[j] = out[j], out[i]
			}
		}
	}
	return out
}

// ActiveEyesForAgent returns every connected eye for one agent, including
// its exact host and grouping identity.
func (s *Server) ActiveEyesForAgent(agent string) []EyeSummary {
	eyes := s.ActiveEyes()
	out := make([]EyeSummary, 0, len(eyes))
	seen := make(map[string]struct{}, len(eyes))
	for _, eye := range eyes {
		if eye.Agent == agent {
			key := eye.Agent + "\x00" + eye.EyeID
			if _, ok := seen[key]; ok {
				continue
			}
			seen[key] = struct{}{}
			out = append(out, eye)
		}
	}
	return out
}

// PairingReady reports whether the agent currently has at least one
// registered, connected eye that is eligible to pair. Registration already
// enforces the plugin policy (name + min-compatible version), so a registered
// eye is by definition compatible. When the agent is running an older plugin
// that never registers, this returns false and the pair-mode switch's
// "enable" intent degrades to non-pairing operation.
func (s *Server) PairingReady(agent string) bool {
	return len(s.ActiveEyesForAgent(agent)) > 0
}

// PairedEyeCount returns the number of currently connected eyes for agent
// that are the recorded routing peer of at least one session. This is
// deliberately different from the selected-process count: a selected eye may
// have no session pair, while a paired eye proves Center has a real
// bidirectional session route through it.
func (s *Server) PairedEyeCount(agent string) int {
	s.pairedEyeMu.Lock()
	paired := make(map[*conn]struct{})
	for _, eye := range s.sessionPairedEye {
		if eye != nil && eye.agent == agent {
			paired[eye] = struct{}{}
		}
	}
	s.pairedEyeMu.Unlock()

	s.mu.RLock()
	defer s.mu.RUnlock()
	active := make(map[*conn]struct{}, len(s.active[agent]))
	for _, eye := range s.active[agent] {
		active[eye] = struct{}{}
	}
	count := 0
	for eye := range paired {
		if _, ok := active[eye]; ok {
			count++
		}
	}
	return count
}

// PairedSessionsForAgent returns every currently connected eye for agent and
// the session IDs whose bidirectional route currently terminates at that eye.
// It intentionally includes idle eyes with an empty list so the UI can show
// the meaningful active/total EYE fraction without conflating it with process
// selection.
func (s *Server) PairedSessionsForAgent(agent string) []EyeSessionSummary {
	s.pairedEyeMu.Lock()
	pairs := make(map[*conn][]string)
	observed := make(map[*conn][]string)
	firstSeen := make(map[*conn]time.Time)
	lastSeen := make(map[*conn]time.Time)
	now := s.now()
	for sessionID, eye := range s.sessionPairedEye {
		if eye != nil && eye.agent == agent {
			pairs[eye] = append(pairs[eye], sessionID)
		}
	}
	for sessionID, state := range s.pairedEyeStates {
		for eye, event := range state.latestByEye {
			if eye.agent != agent || now.Sub(event.observedAt) >= time.Duration(s.cfg.EyeIdleEvictionSec)*time.Second {
				continue
			}
			observed[eye] = append(observed[eye], sessionID)
			if firstSeen[eye].IsZero() || state.firstSeenByEye[eye].Before(firstSeen[eye]) {
				firstSeen[eye] = state.firstSeenByEye[eye]
			}
			if event.observedAt.After(lastSeen[eye]) {
				lastSeen[eye] = event.observedAt
			}
		}
	}
	s.pairedEyeMu.Unlock()

	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]EyeSessionSummary, 0, len(s.active[agent]))
	byIdentity := make(map[string]int, len(s.active[agent]))
	for _, eye := range s.active[agent] {
		if eye.register == nil {
			continue
		}
		ids := pairs[eye]
		if ids == nil {
			ids = []string{}
		}
		sort.Strings(ids)
		observedIDs := observed[eye]
		sort.Strings(observedIDs)
		adminIDs := make([]string, 0)
		for _, sessionID := range observedIDs {
			if !containsString(ids, sessionID) {
				adminIDs = append(adminIDs, sessionID)
			}
		}
		if len(adminIDs) == 0 {
			adminIDs = []string{}
		}
		var observedOut []string
		if len(observedIDs) == 0 {
			observedOut = []string{}
		} else {
			observedOut = observedIDs
		}
		item := EyeSessionSummary{
			Eye: EyeSummary{
				Agent:         agent,
				EyeID:         summaryEyeID(eye.register),
				HostID:        string(eye.register.HostID),
				GroupID:       connectionGroupID(eye),
				GroupingMode:  groupingMode(eye),
				PID:           int(eye.register.EyeProcessId),
				ParentPID:     int(eye.register.ParentProcessId),
				Project:       eye.register.Project,
				Directory:     eye.register.Directory,
				Version:       eye.register.Version,
				StartedAtMs:   eye.register.StartedAtUnixMs,
				Location:      normalizeLocation(eye.location),
				LocationLabel: locationLabel(eye.location),
			},
			SessionIDs:         ids,
			PairedSessionIDs:   ids,
			ObservedSessionIDs: observedOut,
			AdminSessionIDs:    adminIDs,
			FirstSeenAt:        firstSeen[eye], LastSeenAt: lastSeen[eye], IsPaired: len(ids) > 0,
			FirstObservedAt: firstSeen[eye].UnixMilli(), LastObservedAt: lastSeen[eye].UnixMilli(), HasCurrentPair: len(ids) > 0,
		}
		key := agent + "\x00" + item.Eye.EyeID
		if index, ok := byIdentity[key]; ok {
			out[index] = mergeEyeSessionSummary(out[index], item)
		} else {
			byIdentity[key] = len(out)
			out = append(out, item)
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].IsPaired != out[j].IsPaired {
			return out[i].IsPaired
		}
		return out[i].Eye.EyeID < out[j].Eye.EyeID
	})
	return out
}

func mergeEyeSessionSummary(a, b EyeSessionSummary) EyeSessionSummary {
	a.SessionIDs = unionStrings(a.SessionIDs, b.SessionIDs)
	a.PairedSessionIDs = unionStrings(a.PairedSessionIDs, b.PairedSessionIDs)
	a.ObservedSessionIDs = unionStrings(a.ObservedSessionIDs, b.ObservedSessionIDs)
	a.AdminSessionIDs = unionStrings(a.AdminSessionIDs, b.AdminSessionIDs)
	if b.IsPaired {
		a.IsPaired = true
		a.HasCurrentPair = true
	}
	if a.FirstSeenAt.IsZero() || (!b.FirstSeenAt.IsZero() && b.FirstSeenAt.Before(a.FirstSeenAt)) {
		a.FirstSeenAt = b.FirstSeenAt
	}
	if b.LastSeenAt.After(a.LastSeenAt) {
		a.LastSeenAt = b.LastSeenAt
	}
	a.FirstObservedAt = minNonZero(a.FirstObservedAt, b.FirstObservedAt)
	if b.LastObservedAt > a.LastObservedAt {
		a.LastObservedAt = b.LastObservedAt
	}
	return a
}

func unionStrings(a, b []string) []string {
	seen := make(map[string]struct{}, len(a)+len(b))
	out := make([]string, 0, len(a)+len(b))
	for _, values := range [2][]string{a, b} {
		for _, value := range values {
			if _, ok := seen[value]; ok {
				continue
			}
			seen[value] = struct{}{}
			out = append(out, value)
		}
	}
	sort.Strings(out)
	return out
}

func minNonZero(a, b int64) int64 {
	if a == 0 {
		return b
	}
	if b == 0 || a < b {
		return a
	}
	return b
}

func containsString(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}

// SelectProcess sets the selected agent process for an agent. The caller
// provides the agent process PID (the eye PID, since eyes run
// in-process) to select. Returns false when no eye of that process is
// connected. Also records the matched eye's stable identity so subsequent
// identity-based gates (see evaluateSelectedConn) recognise reconnects
// from the same plugin instance even when the PID changes.
func (s *Server) SelectProcess(agent string, pid int) bool {
	return s.SelectProcessInGroup(agent, "local", pid)
}

func (s *Server) SelectProcessInGroup(agent, location string, pid int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	list, ok := s.active[agent]
	if !ok {
		return false
	}
	for _, c := range list {
		if c.register != nil && connectionGroupID(c) == normalizeLocation(location) && (groupingMode(c) == protocol.GroupingModeByHost || connectionProcessPID(c) == pid) {
			identity := connIdentity(c)
			key := selectionKey(agent, location)
			if groupingMode(c) == protocol.GroupingModeByHost {
				s.selectedProcess[key] = 1
				// by_host selects the whole host group, not one MCP/EYE
				// child. WorkBuddy creates one EYE per session, so pinning
				// one EyeInstanceID here would reject every other session.
				delete(s.selectedIdentity, key)
				s.clearPairedEyesInGroupLocked(agent, location, 1)
				return true
			}
			s.selectedProcess[key] = pid
			s.selectedIdentity[key] = identity
			s.clearPairedEyesInGroupLocked(agent, location, pid)
			return true
		}
	}
	return false
}

func (s *Server) clearPairedEyesInGroupLocked(agent, location string, selectedPID int) {
	s.pairedEyeMu.Lock()
	defer s.pairedEyeMu.Unlock()
	for id, pairedEye := range s.sessionPairedEye {
		if pairedEye != nil && pairedEye.agent == agent && connectionGroupID(pairedEye) == normalizeLocation(location) && groupingMode(pairedEye) == protocol.GroupingModeByProcess && connectionProcessPID(pairedEye) != selectedPID {
			delete(s.sessionPairedEye, id)
		}
	}
}

func (s *Server) ClearProcessSelection(agent string) {
	s.ClearProcessSelectionInGroup(agent, "local")
}

func (s *Server) ClearProcessSelectionInGroup(agent, location string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := selectionKey(agent, location)
	delete(s.selectedProcess, key)
	delete(s.selectedIdentity, key)
}

// SelectedProcess returns the currently selected agent process for the agent:
// its process PID and the list of eye connections that belong to it.
func (s *Server) SelectedProcess(agent string) (int, []EyeSummary) {
	return s.SelectedProcessInGroup(agent, "local")
}

func (s *Server) SelectedProcessInGroup(agent, location string) (int, []EyeSummary) {
	selPID := s.resolveSelectionLocked(agent, location)
	s.mu.RLock()
	defer s.mu.RUnlock()
	list := s.active[agent]
	var eyes []EyeSummary
	for _, c := range list {
		if c.register == nil {
			continue
		}
		pp := int(c.register.EyeProcessId)
		if pp <= 0 {
			pp = int(c.register.ParentProcessId)
		}
		if connectionGroupID(c) != normalizeLocation(location) || (groupingMode(c) == protocol.GroupingModeByProcess && pp != selPID) {
			continue
		}
		eyes = append(eyes, EyeSummary{
			Agent:        agent,
			EyeID:        summaryEyeID(c.register),
			HostID:       string(c.register.HostID),
			GroupID:      connectionGroupID(c),
			GroupingMode: groupingMode(c),
			PID:          int(c.register.EyeProcessId),
			ParentPID:    int(c.register.ParentProcessId),
			Project:      c.register.Project,
			Directory:    c.register.Directory,
			Version:      c.register.Version,
			StartedAtMs:  c.register.StartedAtUnixMs,
			Location:     c.location, LocationLabel: locationLabel(c.location),
		})
	}
	if len(eyes) > 0 && groupingModeForList(eyes) == protocol.GroupingModeByHost {
		return 0, eyes
	}
	return selPID, eyes
}

// resolveSelectionLocked returns the selected process PID for the group,
// defaulting to the newest process (highest PID) of that group when nothing
// was selected or the selected one vanished. The fallback is persisted so the
// UI always has a monitored process per agent group.
func (s *Server) resolveSelectionLocked(agent, location string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	list, ok := s.active[agent]
	if !ok || len(list) == 0 {
		return 0
	}
	location = normalizeLocation(location)
	selPID := s.selectedProcess[selectionKey(agent, location)]
	if selPID > 0 && hasProcessInGroupLocked(list, location, selPID) {
		return selPID
	}
	// No explicit selection: default to the newest process of the group so
	// the UI never shows an unmonitored agent. For by_host groups, any eye
	// of the host shares one selection — the first matching eye is the
	// canonical "host" instance. Pinning the identity lets the gate
	// recognise reconnects from the same plugin instance.
	key := selectionKey(agent, location)
	if first := firstEyeInGroup(list, location); first != nil {
		if groupingMode(first) == protocol.GroupingModeByHost {
			s.selectedProcess[key] = 1
			// by_host means every eye in this host group is selected.
			delete(s.selectedIdentity, key)
			return 1
		}
		pid := connectionProcessPID(first)
		s.selectedProcess[key] = pid
		s.selectedIdentity[key] = connIdentity(first)
		return pid
	}
	return 0
}

// firstEyeInGroup returns the eye of the given agent + group that should
// own the default selection. For by_process it is the eye with the
// highest EyeProcessId (the plugin's tie-breaker is "newest process has
// highest PID"); for by_host it is the first eye seen — all by_host
// eyes share the same instance identity. Caller holds s.mu.
func firstEyeInGroup(list []*conn, location string) *conn {
	var best *conn
	for _, c := range list {
		if c.register == nil {
			continue
		}
		if connectionGroupID(c) != location {
			continue
		}
		if groupingMode(c) == protocol.GroupingModeByProcess {
			if best == nil || int(c.register.EyeProcessId) > int(best.register.EyeProcessId) {
				best = c
			}
			continue
		}
		// by_host: any eye works; take the first matching one.
		if best == nil {
			best = c
		}
	}
	return best
}

// hasProcessLocked reports whether any connection of the list belongs to the
// given agent process PID. Caller holds s.mu (read).
func hasProcessLocked(list []*conn, pid int) bool {
	for _, c := range list {
		if c.register == nil {
			continue
		}
		pp := int(c.register.EyeProcessId)
		if pp <= 0 {
			pp = int(c.register.ParentProcessId)
		}
		if pp == pid {
			return true
		}
	}
	return false
}

func hasProcessInGroupLocked(list []*conn, location string, pid int) bool {
	for _, c := range list {
		if c.register != nil && connectionGroupID(c) == normalizeLocation(location) && (groupingMode(c) == protocol.GroupingModeByHost || connectionProcessPID(c) == pid) {
			return true
		}
	}
	return false
}

// pickAgentAndProcess returns the agent and selected process PID. Caller
// holds s.mu.RLock.
func (s *Server) pickAgentAndProcess() (string, string, int) {
	for agent, list := range s.active {
		if len(list) > 0 {
			groupID := connectionGroupID(list[0])
			selPID := s.selectedProcess[selectionKey(agent, groupID)]
			return agent, groupID, selPID
		}
	}
	return "", "", 0
}

// EyeVersions returns the agent name and reported version of each
// connected eye, for display in the TUI status bar.
func (s *Server) EyeVersions() map[string]string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make(map[string]string, len(s.active))
	for agent, conns := range s.active {
		version := ""
		for _, c := range conns {
			if c.register != nil && c.register.Version != "" {
				version = c.register.Version
				break
			}
		}
		out[agent] = version
	}
	return out
}

// Send marshals payload into an envelope of the given frame type and writes it
// to the selected eye. Use SendAll to broadcast.
func (s *Server) Send(frameType string, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("wsserver: encode %s payload: %w", frameType, err)
	}
	return s.sendEnvelope(protocol.Envelope{
		Type:    frameType,
		TS:      protocol.Now(),
		Payload: raw,
	})
}

// SendAll marshals payload into an envelope and writes it to every connected
// eye (used for broadcast frames like remind/abort).
func (s *Server) SendAll(frameType string, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("wsserver: encode %s payload: %w", frameType, err)
	}
	return s.sendAllEnvelopes(protocol.Envelope{
		Type:    frameType,
		TS:      protocol.Now(),
		Payload: raw,
	})
}

// sendEnvelope writes a pre-built envelope to every eye of the selected
// OpenCode process (all workspace eyes sharing that parent PID). A query
// is answered by whichever eye knows the session.
// sendEnvelope writes env to the eyes of the currently selected process.
func (s *Server) sendEnvelope(env protocol.Envelope) error {
	s.mu.RLock()
	agent, groupID, selPID := s.pickAgentAndProcess()
	if agent == "" || selPID <= 0 {
		s.mu.RUnlock()
		return ErrNoPairedEye
	}
	var conns []*conn
	for _, c := range s.active[agent] {
		if c.register == nil {
			continue
		}
		pp := int(c.register.EyeProcessId)
		if pp <= 0 {
			pp = int(c.register.ParentProcessId)
		}
		if connectionGroupID(c) == groupID && (groupingMode(c) == protocol.GroupingModeByHost || pp == selPID) {
			conns = append(conns, c)
		}
	}
	s.mu.RUnlock()
	if len(conns) == 0 {
		return ErrNoPairedEye
	}
	var firstErr error
	for _, c := range conns {
		if err := c.send(env); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// sendEnvelopeTo writes env to the eyes of one named agent's selected
// process. An empty agent falls back to sendEnvelope's legacy selection.
// The process selection is resolved through the agent's connection group
// (the same host/identity key the app uses when it selects), never a
// hard-coded "local" key — a hard-coded key silently misses every selection
// the UI makes and leaves request/query fans-out unable to reach any eye.
func (s *Server) sendEnvelopeTo(agent string, env protocol.Envelope) error {
	if agent == "" {
		return s.sendEnvelope(env)
	}
	s.mu.RLock()
	list, ok := s.active[agent]
	groupID := ""
	for _, c := range list {
		if c.register == nil {
			continue
		}
		groupID = connectionGroupID(c)
		break
	}
	selPID := s.selectedProcess[selectionKey(agent, groupID)]
	if ok && (selPID <= 0 || !hasProcessLocked(list, selPID)) {
		selPID = 0
	}
	var conns []*conn
	if ok {
		for _, c := range list {
			if c.register == nil {
				continue
			}
			pp := int(c.register.EyeProcessId)
			if pp <= 0 {
				pp = int(c.register.ParentProcessId)
			}
			// by_host aggregates the whole host group under one selection
			// (SelectProcessInGroup stores 1, not a real PID), so a host
			// grouped eye qualifies on group alone; by_process eyes must
			// match the selected PID.
			if connectionGroupID(c) == groupID && (groupingMode(c) == protocol.GroupingModeByHost || pp == selPID) {
				conns = append(conns, c)
			}
		}
	}
	s.mu.RUnlock()
	if len(conns) == 0 {
		return ErrNoPairedEye
	}
	var firstErr error
	for _, c := range conns {
		if err := c.send(env); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// sendAllEnvelopes writes a pre-built envelope to every connected eye.
func (s *Server) sendAllEnvelopes(env protocol.Envelope) error {
	s.mu.RLock()
	var conns []*conn
	for _, list := range s.active {
		conns = append(conns, list...)
	}
	s.mu.RUnlock()
	if len(conns) == 0 {
		return ErrNoPairedEye
	}
	var firstErr error
	for _, c := range conns {
		if err := c.send(env); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// SetAgentMdAcks installs the agent.md.set / agent.md.check ack callbacks
// after the server was constructed but BEFORE Run starts (the app builds the
// Agent.MD state store after Config is assembled). Callbacks are read from
// the event loop without locking, mirroring the rest of Config.
func (s *Server) SetAgentMdAcks(
	onSet func(agent string, p protocol.AgentMdSetAckPayload),
	onCheck func(agent string, p protocol.AgentMdCheckAckPayload),
) {
	s.cfg.OnAgentMdSetAck = onSet
	s.cfg.OnAgentMdCheckAck = onCheck
}

// SendToAgent marshals payload into an envelope and writes it to EVERY
// registered eye of the named agent. Used by agent.md.set / agent.md.check:
// each eye of the agent independently applies the command to its own
// AGENTS.md, so every workspace eye must receive it.
func (s *Server) SendToAgent(agent, frameType string, payload any) error {
	if agent == "" {
		return s.SendAll(frameType, payload)
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("wsserver: encode %s payload: %w", frameType, err)
	}
	env := protocol.Envelope{Type: frameType, TS: protocol.Now(), Payload: raw}
	s.mu.RLock()
	list, ok := s.active[agent]
	var conns []*conn
	if ok {
		for _, c := range list {
			if c.register != nil {
				conns = append(conns, c)
			}
		}
	}
	s.mu.RUnlock()
	if len(conns) == 0 {
		return ErrNoPairedEye
	}
	var firstErr error
	for _, c := range conns {
		if err := c.send(env); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// sessionAgentFor returns the agent a session was attributed to (by HTTP
// hooks or by the observe path). Empty when unknown.
func (s *Server) sessionAgentFor(sessionID string) string {
	s.pairedEyeMu.Lock()
	defer s.pairedEyeMu.Unlock()
	return s.sessionAgent[sessionID]
}

// agentAttributedTarget routes a session to any live eye of its attributed
// agent. Used when pairing is disabled for the agent (or for hosts that can
// never pair, see hookAttributedTarget): the sessionID rides in the frame
// payload, so any connected eye of the agent can serve it.
func (s *Server) agentAttributedTarget(agent string) *conn {
	if agent == "" {
		return nil
	}
	s.mu.RLock()
	conns := make([]*conn, 0, len(s.active[agent]))
	for _, c := range s.active[agent] {
		if c.register != nil {
			conns = append(conns, c)
		}
	}
	s.mu.RUnlock()
	candidates := make([]eyeconnect.EyeCandidate, 0, len(conns))
	for _, c := range conns {
		candidates = append(candidates, eyeconnect.EyeCandidate{
			Agent:    c.agent,
			EyeID:    summaryEyeID(c.register),
			Selected: s.isSelectedConn(c),
			Online:   s.isConnected(c),
		})
	}
	picked := eyeconnect.PickHookAttributedTarget(agent, candidates)
	if picked == nil {
		return nil
	}
	for _, c := range conns {
		if summaryEyeID(c.register) == picked.EyeID {
			return c
		}
	}
	return nil
}

// hookAttributedTarget implements the eyeconnect.TypeHookAttributed method
// (see center/internal/eyeconnect/hook_attributed.go): routes a session that
// can never pair to a connected eye of its hook-recorded agent. chatgpt's
// sessions are attributed to the agent by HTTP hooks (SetSessionAgent) and
// its eyes never observe over WebSocket, so no pairing record exists and any
// connected eye of that agent can serve the session — the sessionID rides in
// the frame payload, so the exact eye does not matter.
//
// Returns nil when the session has no agent attribution, when the agent's
// connection method is not hook-attributed, or when no live eye of the agent
// is connected. Other agents (opencode/workbuddy) keep the strict
// pairing gate: an unpaired session must not leak to an arbitrary workspace
// eye (cross-talk protection).
func (s *Server) hookAttributedTarget(sessionID string) *conn {
	s.pairedEyeMu.Lock()
	sessionAgent := s.sessionAgent[sessionID]
	s.pairedEyeMu.Unlock()
	if sessionAgent == "" || eyeconnect.TypeForAgent(sessionAgent) != eyeconnect.TypeHookAttributed {
		return nil
	}
	s.mu.RLock()
	conns := make([]*conn, 0, len(s.active[sessionAgent]))
	for _, c := range s.active[sessionAgent] {
		if c.register != nil {
			conns = append(conns, c)
		}
	}
	s.mu.RUnlock()

	candidates := make([]eyeconnect.EyeCandidate, 0, len(conns))
	for _, c := range conns {
		candidates = append(candidates, eyeconnect.EyeCandidate{
			Agent:    c.agent,
			EyeID:    summaryEyeID(c.register),
			Selected: s.isSelectedConn(c),
			Online:   s.isConnected(c),
		})
	}
	picked := eyeconnect.PickHookAttributedTarget(sessionAgent, candidates)
	if picked == nil {
		return nil
	}
	for _, c := range conns {
		if summaryEyeID(c.register) == picked.EyeID {
			return c
		}
	}
	return nil
}

// SendToPairedEye marshals payload and writes it only to the eye that serves
// the session. The target is resolved per interaction by resolveSendTarget:
// the recorded owner eye first (with the owner-lookup retry/fallback policy),
// then the legacy pairing/attribution resolution. A session with no target at
// all still reports ErrNoPairedEye — guessing a target for an unknown session
// risks duplicate injection across workspaces.
func (s *Server) SendToPairedEye(sessionID, frameType string, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("wsserver: encode %s payload: %w", frameType, err)
	}
	env := protocol.Envelope{Type: frameType, TS: protocol.Now(), Payload: raw}
	target := s.resolveSendTarget(context.Background(), sessionID)
	if target == nil {
		s.captureResult(nil, sessionID, frameType, debuglog.ResultNotFound, fmt.Sprintf("会话 %s 无可用插件，命令未发送", sessionID))
		return ErrNoPairedEye
	}
	err = target.send(env)
	s.captureCommandOut(target, sessionID, frameType)
	if err != nil {
		s.captureResult(target, sessionID, frameType, debuglog.ResultFailure, fmt.Sprintf("命令发送失败：%s", err))
	}
	return err
}

// resolveSendTarget resolves the single eye a session interaction goes to.
// The session's recorded owner eye is the authoritative target: it is looked
// up with the owner-lookup policy (exact identity first, retried once per
// second, then the same-process project-slot fallback — see
// resolveRecordedEye). Everything else is the legacy resolution kept for
// sessions that never reported an owner: pair-mode off routes by the
// attributed agent, a remembered pairing is migrated once when it went stale,
// and a session with no record at all stays unroutable — guessing a target for
// an unknown session risks duplicate injection across workspaces.
func (s *Server) resolveSendTarget(ctx context.Context, sessionID string) *conn {
	sessionAgent := s.sessionAgentResolved(sessionID)
	// The session's recorded owner eye — the eyeID its frames carried, kept on
	// the Session Sheet — is the authoritative send target. Only a connected,
	// selected connection of that exact identity qualifies; when it cannot be
	// found, the lookup waits 1s between five attempts and then accepts a
	// same-process eye whose eyeID differs only in the project slot.
	if eyeID := s.recordedSessionEye(sessionID); eyeID != "" {
		if c := s.resolveRecordedEye(ctx, sessionID, eyeID, "", ""); c != nil {
			return c
		}
	}
	return s.resolveLegacySendTarget(sessionID, sessionAgent)
}

// sessionAgentResolved returns the session's attributed agent, consulting the
// persisted resolver when the in-memory table has no entry (a session restored
// from the sheet after a Center restart) and caching the answer so the table
// converges and persists.
func (s *Server) sessionAgentResolved(sessionID string) string {
	sessionAgent := s.sessionAgentFor(sessionID)
	if sessionAgent == "" && s.cfg.Attribution != nil {
		if agent, ok := s.cfg.Attribution(sessionID); ok && agent != "" {
			s.pairedEyeMu.Lock()
			s.setSessionAgentLocked(sessionID, agent)
			s.pairedEyeMu.Unlock()
			return agent
		}
	}
	return sessionAgent
}

// resolveLegacySendTarget is the resolution used when no recorded owner eye
// serves the session: pair-mode off routes by the attributed agent; a
// remembered pairing is used while it is live and migrated once when it went
// stale; a session that never had a pairing is reported as unroutable.
func (s *Server) resolveLegacySendTarget(sessionID, sessionAgent string) *conn {
	// Pair-mode switch OFF for this agent: no pairing is in play, so route by
	// the session's attributed agent to any live eye of that agent (same
	// semantics as hook-attributed routing but applied to every agent). This
	// keeps reminders/messages flowing when the user chose not to pair, and
	// never consults a remembered "last paired eye".
	if !s.pairingEnabledFor(sessionAgent) {
		if sessionAgent != "" {
			if t := s.agentAttributedTarget(sessionAgent); t != nil {
				return t
			}
		}
		return nil
	}
	paired := s.getPairedEye(sessionID)
	if paired != nil && s.isConnected(paired) && s.isSelectedConn(paired) {
		return paired
	}
	if paired == nil && s.recordedPairedEye(sessionID) == nil {
		// No pairing record at all. For hook-attributed hosts (chatgpt, see
		// eyeconnect.TypeHookAttributed) no pairing can ever form — their
		// sessions arrive over HTTP hooks and their eyes never observe over
		// WebSocket — so delivery falls back to routing by the attributed
		// agent, which is their connection method. Other agents keep the
		// strict gate so an unpaired session never leaks to an arbitrary eye
		// (cross-talk protection).
		if t := s.hookAttributedTarget(sessionID); t != nil {
			return t
		}
		return nil
	}
	stale := paired
	if stale == nil {
		stale = s.recordedPairedEye(sessionID)
	}
	return s.migrateSendTarget(sessionID, stale)
}

// Owner-eye lookup policy (product rule): an eye that is not found right now
// may be mid-reconnect, so the exact lookup is retried once per second, five
// attempts in total. When it is still not found, any connected eye of the same
// agent process — same `${hostID}_${agentPID}_` prefix, different project
// slot — is accepted and remembered as the session's binding.
const (
	eyeLookupAttempts   = 5
	eyeLookupRetryDelay = time.Second
)

// resolveRecordedEye resolves a session's recorded owner eyeID to a live,
// selected connection. The exact identity is tried first (agent and host
// filter the match when non-empty), with eyeLookupAttempts attempts spaced one
// second apart. After the attempts a same-process eye of another project slot
// is accepted; that binding is written back (memory + Session Sheet) so later
// interactions skip the wait, and is marked as a fallback so its "session not
// found" answer is never treated as authoritative. nil when nothing matches.
func (s *Server) resolveRecordedEye(ctx context.Context, sessionID, eyeID, agent, host string) *conn {
	for attempt := 0; attempt < eyeLookupAttempts; attempt++ {
		if c := s.exactEyeByID(eyeID, agent, host); c != nil {
			return c
		}
		if attempt == eyeLookupAttempts-1 {
			break
		}
		if !s.waitBeforeEyeRetry(ctx) {
			return nil
		}
	}
	if c := s.sameProcessEye(sessionID, eyeID, agent, host); c != nil {
		s.bindFallbackEye(sessionID, c)
		return c
	}
	return nil
}

// exactEyeByID returns the connected, selected eye registered with exactly
// this eyeID. agent and host, when non-empty, must match too (multi-host
// disambiguation); a same-ID eye on another host is never addressed.
func (s *Server) exactEyeByID(eyeID, agent, host string) *conn {
	c := s.connByEyeID(agent, eyeID)
	if c == nil || !s.isSelectedConn(c) {
		return nil
	}
	if host != "" && (c.register == nil || string(c.register.HostID) != host) {
		return nil
	}
	return c
}

// sameProcessEye finds a connected, selected eye of the same agent process as
// the recorded eyeID: same host + agent PID, different project slot. The
// process prefix is built from each candidate's REGISTERED identity (hostID and
// agent PID), never by splitting the recorded string — the project slot may
// itself contain underscores, so the string cannot be split reliably. It
// prefers the eye registered on the session's directory, then the newest
// registration. nil when nothing matches.
func (s *Server) sameProcessEye(sessionID, eyeID, agent, host string) *conn {
	s.pairedEyeMu.Lock()
	sessionDir := s.sessionDir[sessionID]
	s.pairedEyeMu.Unlock()
	s.mu.RLock()
	var candidates []*conn
	if agent == "" {
		for _, list := range s.active {
			candidates = append(candidates, list...)
		}
	} else {
		candidates = append(candidates, s.active[agent]...)
	}
	s.mu.RUnlock()
	var dirMatch, newest *conn
	for _, c := range candidates {
		if c == nil || c.register == nil {
			continue
		}
		if string(c.register.EyeID) == "" || string(c.register.EyeID) == eyeID {
			continue
		}
		pid := s.eyeProcessPID(c)
		if pid <= 0 {
			continue
		}
		if !strings.HasPrefix(eyeID, fmt.Sprintf("%s_%d_", c.register.HostID, pid)) {
			continue
		}
		if host != "" && string(c.register.HostID) != host {
			continue
		}
		if !s.isConnected(c) || !s.isSelectedConn(c) {
			continue
		}
		if sessionDir != "" && c.register.Directory == sessionDir {
			dirMatch = c
			continue
		}
		newest = c
	}
	if dirMatch != nil {
		return dirMatch
	}
	return newest
}

// eyeProcessPID returns the agent PID a connection reports for its process: the
// explicit agentPID first (the value the eyeID's middle segment names), then
// the eye/parent process identity the selection gate groups by.
func (s *Server) eyeProcessPID(c *conn) int {
	if c == nil || c.register == nil {
		return 0
	}
	if pid := int(c.register.AgentPID); pid > 0 {
		return pid
	}
	return connectionProcessPID(c)
}

// waitBeforeEyeRetry pauses one owner-lookup retry step. Tests replace s.sleep
// so the wait is instant; production sleeps but stays context-aware.
func (s *Server) waitBeforeEyeRetry(ctx context.Context) bool {
	if s.sleep != nil {
		s.sleep(eyeLookupRetryDelay)
		return ctx == nil || ctx.Err() == nil
	}
	if ctx == nil {
		time.Sleep(eyeLookupRetryDelay)
		return true
	}
	timer := time.NewTimer(eyeLookupRetryDelay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

// bindFallbackEye writes the same-process fallback eye back as the session's
// binding (arbitration state, routing entry, Session Sheet) and marks it as a
// fallback guess: the eye only differs by project slot, so it may simply serve
// another workspace and its "session not found" must not be trusted.
func (s *Server) bindFallbackEye(sessionID string, c *conn) {
	s.pairedEyeMu.Lock()
	state := s.pairedEyeStates[sessionID]
	if state == nil {
		state = &pairedEyeState{latestByEye: make(map[*conn]observedEvent), firstSeenByEye: make(map[*conn]time.Time)}
		s.pairedEyeStates[sessionID] = state
	}
	state.pairedEye = c
	state.pairedEyeObservedAt = s.now()
	state.disconnectedAt = time.Time{}
	s.sessionPairedEye[sessionID] = c
	s.sessionEyeFallback[sessionID] = true
	s.pairedEyeMu.Unlock()
	if s.cfg.OnSessionEye != nil {
		s.cfg.OnSessionEye(sessionID, connEyeID(c))
	}
	s.emitPairedEye(sessionID, activitylog.ActionPairedEyeSwitched, activitylog.ResultSuccess, "owner eye missing; bound to a same-process eye of another project slot", c)
}

// isFallbackSessionEye reports whether the session's recorded eyeID was
// written by the same-process fallback (see bindFallbackEye) rather than by a
// real report.
func (s *Server) isFallbackSessionEye(sessionID string) bool {
	s.pairedEyeMu.Lock()
	defer s.pairedEyeMu.Unlock()
	return s.sessionEyeFallback[sessionID]
}

// recordedPairedEye returns the paired eye remembered by the arbitration
// state, even when the routing entry in sessionPairedEye was cleared (e.g.
// by a process-selection switch). Nil when the session never reported.
func (s *Server) recordedPairedEye(sessionID string) *conn {
	s.pairedEyeMu.Lock()
	defer s.pairedEyeMu.Unlock()
	if state := s.pairedEyeStates[sessionID]; state != nil {
		return state.pairedEye
	}
	return nil
}

// migrateSendTarget rebinds a session whose recorded paired eye is no longer
// usable (disconnected, or the selection moved to another process) to a live
// eye: it prefers the same-group candidate the pairing arbitration has already
// heard from, then the workspace/agent fallback target. The rebind is atomic
// with the paired-eye state so concurrent senders converge on one target.
func (s *Server) migrateSendTarget(sessionID string, stale *conn) *conn {
	candidate := s.liveSendCandidate(sessionID, stale)
	if candidate == nil {
		candidate = s.fallbackTarget(sessionID)
	}
	if candidate == nil {
		return nil
	}
	s.pairedEyeMu.Lock()
	if state := s.pairedEyeStates[sessionID]; state != nil {
		state.pairedEye = candidate
		state.pairedEyeObservedAt = s.now()
		state.disconnectedAt = time.Time{}
	}
	s.sessionPairedEye[sessionID] = candidate
	s.pairedEyeMu.Unlock()
	s.emitPairedEye(sessionID, activitylog.ActionPairedEyeCommandRouted, activitylog.ResultSuccess, "send target re-routed to live eye", candidate)
	return candidate
}

// liveSendCandidate returns the freshest connected observation from an eye of
// the stale pair's group, mirroring the takeover policy of reapPairedEyes.
func (s *Server) liveSendCandidate(sessionID string, stale *conn) *conn {
	s.pairedEyeMu.Lock()
	var candidates []observedEvent
	if state := s.pairedEyeStates[sessionID]; state != nil {
		candidates = make([]observedEvent, 0, len(state.latestByEye))
		for _, event := range state.latestByEye {
			candidates = append(candidates, event)
		}
	}
	s.pairedEyeMu.Unlock()
	return s.latestConnectedCandidate(candidates, stale).conn
}

// SendToPairedEyeRequest delivers one correlated request to the session's eye
// and waits for its response. Target resolution is shared with
// SendToPairedEye (resolveSendTarget) — the recorded owner eye first with the
// owner-lookup retry/fallback policy, then the legacy pairing/attribution
// resolution — so hook-attributed sessions of NOT_PAIRABLE hosts
// (chatgpt/workbuddy) reach their single connected eye even without a pairing
// record.
func (s *Server) SendToPairedEyeRequest(ctx context.Context, sessionID, reqID, frameType string, payload any) (protocol.Envelope, error) {
	target := s.resolveSendTarget(ctx, sessionID)
	if target == nil {
		return protocol.Envelope{}, ErrNoPairedEye
	}
	env, err := s.requestOnConn(ctx, target, reqID, sessionID, frameType, payload)
	if err == nil {
		return env, nil
	}
	return protocol.Envelope{}, err
}

func (s *Server) fallbackTarget(sessionID string) *conn {
	s.pairedEyeMu.Lock()
	sessionDir := s.sessionDir[sessionID]
	sessionAgent := s.sessionAgent[sessionID]
	s.pairedEyeMu.Unlock()
	s.mu.RLock()
	agent, _, selPID := s.pickAgentAndProcess()
	if sessionAgent != "" {
		agent = sessionAgent
		if list, ok := s.active[agent]; ok && len(list) > 0 {
			selPID = s.selectedProcess[selectionKey(agent, connectionGroupID(list[0]))]
		}
	}
	hasSelected := agent != "" && selPID > 0
	var target *conn
	if hasSelected {
		for _, c := range s.active[agent] {
			if c.register == nil || !s.isSelectedConn(c) {
				continue
			}
			if sessionDir != "" && c.register.Directory == sessionDir {
				target = c
				break
			}
			if target == nil {
				target = c
			}
		}
	}
	s.mu.RUnlock()
	if target != nil {
		return target
	}
	// No selected process: any eye of the reporting agent can serve the
	// request — prefer a session-scoped eye over a host eye.
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, c := range s.active[agent] {
		if c.register == nil {
			continue
		}
		if strings.Contains(c.register.Directory, agentMarker(agent)) {
			return c
		}
		if target == nil {
			target = c
		}
	}
	return target
}

func connectionProcessPID(c *conn) int {
	pp := int(c.register.EyeProcessId)
	if pp <= 0 {
		pp = int(c.register.ParentProcessId)
	}
	return pp
}

func (s *Server) requestOnConn(ctx context.Context, c *conn, reqID, sessionID, frameType string, payload any) (protocol.Envelope, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return protocol.Envelope{}, fmt.Errorf("wsserver: encode %s payload: %w", frameType, err)
	}
	ch := make(chan protocol.Envelope, 1)
	s.mu.Lock()
	s.pending[reqID] = pendingRequest{ch: ch, conn: c, sessionID: sessionID, taskType: commandEventName(frameType)}
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.pending, reqID)
		s.mu.Unlock()
	}()
	if err := c.send(protocol.Envelope{Type: frameType, ID: reqID, TS: protocol.Now(), Payload: raw}); err != nil {
		s.captureResult(c, payloadSessionID(raw), frameType, debuglog.ResultFailure, fmt.Sprintf("命令发送失败：%s", err))
		return protocol.Envelope{}, fmt.Errorf("%w: %v", errRequestSend, err)
	}
	select {
	case env := <-ch:
		if env.Type == protocol.FrameError {
			var p protocol.ErrorPayload
			if decode(env, &p) == nil {
				return protocol.Envelope{}, fmt.Errorf("%s: %s", p.Code, p.Message)
			}
		}
		return env, nil
	case <-ctx.Done():
		s.captureResult(c, payloadSessionID(raw), frameType, debuglog.ResultTimeout, "等待命令响应超时")
		return protocol.Envelope{}, ctx.Err()
	}
}

// SendToSession marshals payload and writes it only to the eye that serves
// the session, or failing that the eye whose workspace directory matches
// the session's. Unlike SendToPairedEye it does NOT fall back to the selected
// process: a session that no connected eye knows about is reported as
// ErrNoPairedEye. This is the right contract for the session-test endpoints,
// where a bogus sessionID must surface as "not found" rather than being
// delivered to an unrelated process. The directory fallback scans every
// agent's eyes: a session's directory identifies its serving agent, so
// matching on it must not be limited to one agent's process set.
func (s *Server) SendToSession(sessionID, frameType string, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("wsserver: encode %s payload: %w", frameType, err)
	}
	env := protocol.Envelope{Type: frameType, TS: protocol.Now(), Payload: raw}
	if pairedEye := s.getPairedEye(sessionID); pairedEye != nil && s.isSelectedConn(pairedEye) {
		if err := pairedEye.send(env); err == nil {
			s.emitPairedEye(sessionID, activitylog.ActionPairedEyeCommandRouted, activitylog.ResultSuccess, frameType, pairedEye)
			s.captureCommandOut(pairedEye, sessionID, frameType)
			return nil
		}
	}
	s.emitPairedEye(sessionID, activitylog.ActionPairedEyeRouteFailed, activitylog.ResultFailure, frameType, nil)
	s.captureResult(nil, sessionID, frameType, debuglog.ResultNotFound, fmt.Sprintf("会话 %s 无配对插件，命令未发送", sessionID))
	return ErrNoPairedEye
}

func (s *Server) emitPairedEye(sessionID, action, result, detail string, c *conn) {
	// The paired-eye lifecycle is a session fact and belongs in the unified
	// debug log (kind=watchdog, type=session.paired_eye) even without the
	// activity callback wired (tests).
	if s.cfg.DebugLog != nil {
		agent := ""
		if c != nil {
			agent = c.agent
		}
		s.cfg.DebugLog.AppendDecision(agent, sessionID, action, detail)
	}
	if s.cfg.OnPairedEyeActivity == nil {
		return
	}
	s.cfg.OnPairedEyeActivity(PairedEyeActivity{SessionID: sessionID, Action: action, Result: result, Detail: detail, PairedEye: pairedEyeSnapshot(c, action)})
}

func pairedEyeSnapshot(c *conn, transition string) activitylog.PairedEyeSnapshot {
	if c == nil || c.register == nil {
		return activitylog.PairedEyeSnapshot{LastTransition: transition}
	}
	return activitylog.PairedEyeSnapshot{Agent: c.agent, HostID: string(c.register.HostID), EyeID: string(c.register.EyeID), PID: c.register.EyeProcessId, Location: normalizeLocation(c.location), ConnectionState: "connected", LastTransition: transition}
}

func observedSessionID(event observedEvent) string {
	switch event.kind {
	case protocol.EventUserTextInput, protocol.EventUserCommand, protocol.EventAgentTextOutput, protocol.EventAgentToolCall, protocol.EventAgentSystemInfo:
		return event.active.SessionID
	case protocol.EventSessionAbort:
		return event.abort.SessionID
	case protocol.EventSessionIdle:
		return event.idle.SessionID
	case protocol.EventSessionDeleted:
		return event.deleted.SessionID
	case protocol.EventBossQuiet:
		return event.boss.SessionID
	case protocol.EventBossStop:
		return event.bossStop.SessionID
	default:
		return ""
	}
}

// getPairedEye returns the eye connection that serves a session, or nil when no
// paired eye has been recorded yet. Caller may be any goroutine.
func (s *Server) getPairedEye(sessionID string) *conn {
	if sessionID == "" {
		return nil
	}
	s.pairedEyeMu.Lock()
	pairedEye := s.sessionPairedEye[sessionID]
	s.pairedEyeMu.Unlock()
	return pairedEye
}

func (s *Server) isPairedEyeEvent(c *conn, sessionID string) bool {
	return c != nil && c == s.getPairedEye(sessionID)
}

// setPairedEye records the eye connection that last reported activity for a
// session. Caller may be any goroutine.
func (s *Server) setPairedEye(sessionID string, c *conn) {
	if sessionID == "" || c == nil {
		return
	}
	s.pairedEyeMu.Lock()
	s.sessionPairedEye[sessionID] = c
	s.pairedEyeMu.Unlock()
}

func (s *Server) rebindPairedEye(c *conn) {
	if c == nil || c.register == nil {
		return
	}
	s.pairedEyeMu.Lock()
	defer s.pairedEyeMu.Unlock()
	for id, state := range s.pairedEyeStates {
		if state.pairedEye == nil || state.disconnectedAt.IsZero() || !sameStableEye(state.pairedEye, c) {
			continue
		}
		previous := state.pairedEye
		state.pairedEye = c
		state.pairedEyeObservedAt = s.now()
		state.disconnectedAt = time.Time{}
		s.sessionPairedEye[id] = c
		if event, ok := state.latestByEye[previous]; ok {
			event.conn = c
			state.latestByEye[c] = event
			delete(state.latestByEye, previous)
		}
	}
}

func sameStableEye(a, b *conn) bool {
	if a == nil || b == nil || a.register == nil || b.register == nil || a.agent != b.agent {
		return false
	}
	if a.register.EyeID != "" || b.register.EyeID != "" {
		return a.register.EyeID != "" && a.register.EyeID == b.register.EyeID
	}
	return a.register.EyeInstanceID != "" && a.register.EyeInstanceID == b.register.EyeInstanceID
}

func (s *Server) observe(sessionID string, c *conn, event observedEvent) bool {
	if sessionID == "" || c == nil {
		return false
	}
	// The last-communication record IS the pairing: every observation
	// refreshes which eye last served the session, for every agent — the
	// UI's per-eye session lists and the paired status read exactly this.
	// Latest reporter wins: any accepted observation takes the session over —
	// even from an eye that is not currently bound — because the eye that
	// just reported the session is the one that can serve it next (send,
	// poll), and its identity is stamped as the session's owner eye below.
	//
	// Pairing only exists for agents whose connection method can actually
	// pair (eyeconnect.SupportsPairing). Hosts outside that whitelist
	// (workbuddy, chatgpt, …) still get their last-communication records
	// (UI session lists need them) but never claim a "专属 Eye": no
	// pairedEye state, no sessionPairedEye routing entry, no paired_eye_*
	// lifecycle events — showing pairing events for a host that does not
	// support pairing is misleading.
	canPair := eyeconnect.SupportsPairing(c.agent)
	// An ACCEPTED observation makes this connection the session's owner: record
	// its identity (the CONNECTION's registered eyeID — never a frame-level
	// claim) on the Session Sheet, so later polls and commands route back to
	// exactly this eye. A real report also supersedes any same-process fallback
	// guess (bindFallbackEye). A rejected observation must not stamp.
	stampOwner := func(accepted bool) bool {
		if accepted {
			if s.cfg.OnSessionEye != nil {
				s.cfg.OnSessionEye(sessionID, connEyeID(c))
			}
			s.pairedEyeMu.Lock()
			delete(s.sessionEyeFallback, sessionID)
			s.pairedEyeMu.Unlock()
		}
		return accepted
	}
	s.pairedEyeMu.Lock()
	s.setSessionAgentLocked(sessionID, c.agent)
	s.pairedEyeMu.Unlock()
	now := s.now()
	s.pairedEyeMu.Lock()
	state := s.pairedEyeStates[sessionID]
	if state == nil {
		state = &pairedEyeState{latestByEye: make(map[*conn]observedEvent), firstSeenByEye: make(map[*conn]time.Time)}
		s.pairedEyeStates[sessionID] = state
	}
	s.observationSeq++
	event.conn = c
	event.sequence = s.observationSeq
	event.observedAt = now
	state.latestByEye[c] = event
	if _, ok := state.firstSeenByEye[c]; !ok {
		state.firstSeenByEye[c] = now
	}
	if !canPair {
		// Session observed and recorded. The return value tells the caller
		// whether this event should be processed as a live session action
		// (sheet upsert + activity). Hook-attributed hosts (chatgpt) build
		// their sheet entries server-side from the HTTP hook, never from the
		// observation stream, so they keep the historical "not handled via
		// eyes" answer; event-driven non-pairing hosts (workbuddy) still need
		// the event processed (their sessions are only visible in Center
		// through this stream) — just without any pairing claim.
		s.pairedEyeMu.Unlock()
		return stampOwner(eyeconnect.TypeForAgent(c.agent) != eyeconnect.TypeHookAttributed)
	}
	previous := state.pairedEye
	state.pairedEye = c
	state.pairedEyeObservedAt = now
	state.disconnectedAt = time.Time{}
	s.sessionPairedEye[sessionID] = c
	s.pairedEyeMu.Unlock()
	if previous == nil {
		s.emitPairedEye(sessionID, activitylog.ActionPairedEyeClaimed, activitylog.ResultSuccess, "first observation", c)
	} else if previous != c {
		s.emitPairedEye(sessionID, activitylog.ActionPairedEyeSwitched, activitylog.ResultSuccess, "latest reporter took over", c)
	}
	// 配对开关只影响发送侧（关闭时按归属 agent 路由）；收消息侧一视同仁——
	// 每次上报都刷新绑定与活动记录，供 UI 展示。
	return stampOwner(true)
}

// pairingEnabledFor consults the runtime pairing gate (supported host + a
// compatible eye registered). Nil config (legacy) and hosts whose connection
// method cannot pair at all always fall back to "enabled" so existing
// behaviour is never broken.
func (s *Server) pairingEnabledFor(agent string) bool {
	if s.cfg.PairingEnabled == nil {
		return true
	}
	return s.cfg.PairingEnabled(agent)
}

// setDir records the workspace directory a session belongs to (from the latest
// event frame). Kept separately from the paired eye connection so reminders can be
// routed precisely even after the paired eye disconnects.
func (s *Server) setDir(sessionID, directory string) {
	if sessionID == "" || directory == "" {
		return
	}
	s.pairedEyeMu.Lock()
	s.sessionDir[sessionID] = directory
	s.pairedEyeMu.Unlock()
}

// SetProjectResolver installs the session → project resolver used to stamp
// DebugEvent.Project. The closure typically looks up the sheet's Node.Project
// (the agent-reported value saved by the poller on each successful poll).
func (s *Server) SetProjectResolver(f func(sessionID string) string) {
	s.projectResolver = f
}

// SetSessionDir records the workspace directory a session belongs to so
// SendToSession/SendToPairedEye can route frames to the eye whose registered
// directory matches — used for sessions created by agent-native hooks that
// never touch a WebSocket connection.
func (s *Server) SetSessionDir(sessionID, directory string) {
	s.setDir(sessionID, directory)
}

// SetSessionAgent records which agent reported a session, so frames fall back
// to that agent's eyes when no paired eye or directory route exists.
func (s *Server) SetSessionAgent(sessionID, agent string) {
	if sessionID == "" || agent == "" {
		return
	}
	s.pairedEyeMu.Lock()
	s.setSessionAgentLocked(sessionID, agent)
	s.pairedEyeMu.Unlock()
}

// BindSessionSource records an HTTP hook session paired eye only when the claimed
// identity exactly matches a currently registered eye. Hook fields are
// transport input, not authority: unmatched and incomplete claims leave the
// paired eye unset so callers may use their legacy metadata fallback.
func (s *Server) BindSessionSource(sessionID, agent string, source protocol.HookSource) bool {
	if sessionID == "" || agent == "" || !source.IsComplete() {
		return false
	}
	// Pair-mode switch OFF: do not establish hook-source pairings for this
	// agent either; the session keeps agent-attribution routing only.
	if !s.pairingEnabledFor(agent) {
		return false
	}
	if protocol.DeriveEyeID(protocol.EyeIdentity{
		HostID: source.HostID, AgentPID: source.PID(), EyeStartedAtMs: source.EyeStartedAtMs,
	}) != source.RegisteredEyeID() {
		return false
	}
	pairedEye := s.matchHookSourceEye(agent, source)
	if pairedEye == nil {
		return false
	}
	s.bindPairedEye(sessionID, pairedEye)
	return true
}

// MatchSessionSource verifies a hook source claim against a registered eye and
// returns that eye's identity (the CONNECTION's registered eyeID) — the same
// routing key an observed frame records on the Session Sheet. Unlike
// BindSessionSource it is independent of the pairing switch and of the
// process-identity completeness rule: hosts that pin the NOT_PAIRABLE identity
// (claude, chatgpt) claim `hostID_-1_-1` and are matched by host + eyeID, with
// the process fields verified only when the claim carries them. A hook-reported
// session therefore follows the same owner-based routing as an observed one.
func (s *Server) MatchSessionSource(agent string, source protocol.HookSource) (string, bool) {
	if agent == "" || source.HostID == "" || source.RegisteredEyeID() == "" {
		return "", false
	}
	c := s.matchHookSourceEye(agent, source)
	if c == nil {
		return "", false
	}
	return connEyeID(c), true
}

// matchHookSourceEye finds the registered connection a hook source claim names:
// host, eyeID, and — when the claim carries them — the process identity fields
// must all match, so a claim can only ever point at a real eye of that host.
func (s *Server) matchHookSourceEye(agent string, source protocol.HookSource) *conn {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, candidate := range s.active[agent] {
		if candidate.register == nil || candidate.register.HostID != source.HostID || candidate.register.EyeID != source.RegisteredEyeID() {
			continue
		}
		if source.PID() > 0 && candidate.register.AgentPID != source.PID() {
			continue
		}
		if source.EyeStartedAtMs > 0 && candidate.register.EyeStartedAtMs != source.EyeStartedAtMs {
			continue
		}
		if source.AgentProcessPID != nil && (candidate.register.AgentProcessPID == nil || *candidate.register.AgentProcessPID != *source.AgentProcessPID) {
			continue
		}
		return candidate
	}
	return nil
}

// UnpairSession immediately clears the routing pair while retaining all
// observations for the session.
func (s *Server) UnpairSession(sessionID string) bool {
	if sessionID == "" {
		return false
	}
	s.pairedEyeMu.Lock()
	state := s.pairedEyeStates[sessionID]
	if state == nil || state.pairedEye == nil {
		s.pairedEyeMu.Unlock()
		return false
	}
	paired := state.pairedEye
	state.pairedEye = nil
	state.pairedEyeObservedAt = time.Time{}
	state.disconnectedAt = time.Time{}
	delete(s.sessionPairedEye, sessionID)
	s.pairedEyeMu.Unlock()
	s.emitPairedEye(sessionID, activitylog.ActionPairedEyeUnpaired, activitylog.ResultSuccess, "session unpaired", paired)
	return true
}

func (s *Server) bindPairedEye(sessionID string, c *conn) {
	s.pairedEyeMu.Lock()
	state := s.pairedEyeStates[sessionID]
	if state == nil {
		state = &pairedEyeState{latestByEye: make(map[*conn]observedEvent), firstSeenByEye: make(map[*conn]time.Time)}
		s.pairedEyeStates[sessionID] = state
	}
	state.pairedEye = c
	state.pairedEyeObservedAt = s.now()
	state.disconnectedAt = time.Time{}
	s.sessionPairedEye[sessionID] = c
	s.pairedEyeMu.Unlock()
}

// clearPairedEye drops every session-paired eye entry pointing at c (called when the
// connection is torn down, so reminders fall back to the process eyes).
func (s *Server) clearPairedEye(c *conn) {
	s.pairedEyeMu.Lock()
	now := s.now()
	for id, state := range s.pairedEyeStates {
		if state.pairedEye == c {
			state.disconnectedAt = now
			s.emitPairedEye(id, activitylog.ActionPairedEyeDisconnect, activitylog.ResultSuccess, "eye disconnected", c)
		}
	}
	s.pairedEyeMu.Unlock()
	s.failPending(c, errorEnvelope("disconnect", "eye disconnected"))
}

func (s *Server) reapPairedEyes(now time.Time) {
	timeout := time.Duration(s.cfg.SessionEyePairTimeoutSec) * time.Second
	s.pairedEyeMu.Lock()
	for id, state := range s.pairedEyeStates {
		if state.pairedEye != nil && now.Sub(state.pairedEyeObservedAt) >= timeout {
			paired := state.pairedEye
			state.pairedEye = nil
			state.pairedEyeObservedAt = time.Time{}
			state.disconnectedAt = time.Time{}
			delete(s.sessionPairedEye, id)
			s.emitPairedEye(id, activitylog.ActionPairedEyeDisconnect, activitylog.ResultTimeout, "pair observation timeout", paired)
		}
	}
	s.pairedEyeMu.Unlock()
}

func (s *Server) latestConnectedCandidate(candidates []observedEvent, pairedEye *conn) observedEvent {
	var best observedEvent
	for _, candidate := range candidates {
		if candidate.conn == pairedEye || !sameEyeGroup(pairedEye, candidate.conn) || candidate.sequence <= best.sequence || !s.isConnected(candidate.conn) {
			continue
		}
		best = candidate
	}
	return best
}

func (s *Server) isConnected(c *conn) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, candidate := range s.active[c.agent] {
		if candidate == c {
			return true
		}
	}
	return false
}

func (s *Server) applyObservedEvent(event observedEvent) {
	switch event.kind {
	case protocol.EventUserTextInput, protocol.EventUserCommand, protocol.EventAgentTextOutput, protocol.EventAgentToolCall, protocol.EventAgentSystemInfo:
		if s.cfg.OnActive != nil {
			s.cfg.OnActive(event.active, event.conn.agent, hostOf(event.conn))
		}
	case protocol.EventSessionAbort:
		if s.cfg.OnAbort != nil {
			s.cfg.OnAbort(event.abort)
		}
	case protocol.EventSessionIdle:
		if s.cfg.OnIdle != nil {
			s.cfg.OnIdle(event.idle)
		}
	case protocol.EventSessionDeleted:
		if s.cfg.OnDeleted != nil {
			s.cfg.OnDeleted(event.deleted)
		}
	case protocol.EventBossQuiet:
		if s.cfg.OnBoss != nil {
			s.cfg.OnBoss(event.boss)
		}
	case protocol.EventBossStop:
		if s.cfg.OnBossStop != nil {
			s.cfg.OnBossStop(event.bossStop)
		}
	}
}

func sameEyeGroup(a, b *conn) bool {
	if a == nil || b == nil || a.register == nil || b.register == nil || a.agent != b.agent {
		return false
	}
	mode := protocol.GroupingModeForAgent(a.agent)
	if mode == protocol.GroupingModeByHost {
		return a.register.HostID == b.register.HostID
	}
	return connectionProcessPID(a) == connectionProcessPID(b)
}

// handleEye upgrades an accepted /eye request and serves its read loop.
func (s *Server) handleEye(w http.ResponseWriter, r *http.Request) {
	ws, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return // Upgrade already wrote the HTTP error response.
	}
	c := &conn{ws: ws, name: r.RemoteAddr, location: locationFromRemoteAddr(r.RemoteAddr), lastHeartbeat: time.Now()}

	s.captureConnOpen(c)
	s.readLoop(c)
}

// readLoop consumes messages until the connection fails or is closed. Every
// inbound message must be the unified EYE → Center envelope
// {time, host, agentType, sessionID, sessionName, event{type, detail, status}}.
// A message that fails the required-field contract — including a pre-migration
// {type, id, ts, payload} frame — is rejected and recorded in the debug log,
// never silently dropped (no dual-format compatibility layer, per the
// migration doc).
func (s *Server) readLoop(c *conn) {
	defer func() {
		s.captureConnClosed(c)
		_ = c.close()
		s.clearPairedEye(c)
		s.mu.Lock()
		if c.agent != "" {
			s.removeConnLocked(c)
		}
		s.mu.Unlock()
		if s.cfg.OnDisconnect != nil {
			s.cfg.OnDisconnect()
		}
	}()

	for {
		_, data, err := c.ws.ReadMessage()
		if err != nil {
			return
		}
		var env protocol.EventEnvelope
		if err := json.Unmarshal(data, &env); err != nil {
			_ = c.send(errorEnvelope("bad_frame", err.Error()))
			continue
		}
		if !env.Valid() || !protocol.AcceptedEventType(env.Event.Type) {
			s.rejectInboundFrame(c, env, data)
			continue
		}
		c.touch()
		s.dispatch(c, env)
	}
}

// rejectInboundFrame handles a message that is not a valid unified envelope:
// required fields time/host/agentType/event.type/event.detail are missing, an
// unknown event type was used, or the message uses a legacy {type,id,ts,payload}
// frame (which shares the "type" and "host" keys but has no "event"). The
// rejection is written to the debug log (when capture is enabled) so a
// leftover old-format sender is exposed instead of silently dropped.
func (s *Server) rejectInboundFrame(c *conn, env protocol.EventEnvelope, raw []byte) {
	var legacy struct {
		Type string `json:"type"`
	}
	_ = json.Unmarshal(raw, &legacy)
	reason := "missing required fields (time/host/agentType/event.type/event.detail)"
	if legacy.Type != "" && env.Event.Type == "" {
		reason = fmt.Sprintf("旧信封帧 type=%q 已被新版统一信封替代，直接拒绝", legacy.Type)
	} else if !protocol.AcceptedEventType(env.Event.Type) {
		reason = fmt.Sprintf("未知事件类型 %q，直接拒绝", env.Event.Type)
	}
	s.captureRejectedInbound(c, env, reason)
}

// dispatch routes a decoded unified envelope to its handler. Each
// gate-checked branch first establishes the eye↔session pairing via observe()
// (so a freshly connected eye can build pairings before any selection state
// exists), then evaluates the selection gate. When the gate denies, the
// reason is recorded on the inbound debug event and logged once per denial so
// the runtime log captures why an eye was rejected.
func (s *Server) dispatch(c *conn, env protocol.EventEnvelope) {
	s.captureInbound(c, env)
	if s.cfg.OnInboundFrame != nil {
		s.cfg.OnInboundFrame(env)
	}
	detail, err := env.Event.DetailObject()
	if err != nil {
		_ = c.send(errorEnvelope("bad_detail", err.Error()))
		return
	}
	// The unified envelope's sessionName replaces the removed event.session_info
	// type: refresh the sheet name from any envelope that carries one.
	if env.SessionName != "" && env.SessionID != "" && s.cfg.OnSessionInfo != nil {
		s.cfg.OnSessionInfo(protocol.SessionInfoPayload{SessionID: env.SessionID, Title: env.SessionName, Directory: detail.Str("directory")})
	}

	switch env.Event.Type {
	case protocol.EventHeartbeat:
		// Lease already refreshed by touch().
	case protocol.EventRegister:
		var p protocol.RegisterDetail
		if detail.Parse(&p) != nil {
			_ = c.send(errorEnvelope("bad_register", "register detail decode failed"))
			return
		}
		s.handleRegister(c, registerPayloadFromDetail(env.AgentType, env.Host, p))
	case protocol.EventUnregister:
		var p protocol.UnregisterDetail
		if detail.Parse(&p) == nil && s.cfg.OnUnregister != nil {
			s.cfg.OnUnregister(protocol.UnregisterPayload{Reason: p.Reason})
		}
		_ = c.close()
	case protocol.EventUserTextInput:
		if ok, reason := s.evaluateSelectedConn(c); !ok {
			s.recordGateDenial(c, env, reason)
			return
		}
		var p protocol.UserTextInputDetail
		if detail.Parse(&p) == nil {
			active := protocol.ActivePayload{SessionID: env.SessionID, SessionName: env.SessionName, Model: p.Model, Directory: p.Directory, ParentSessionID: protocol.DirectParent(p.ParentSessionID, p.ParentID, p.Ancestors), UpdatedAt: p.UpdatedAt, User: true, ProjectName: env.ProjectName}
			if s.observe(active.SessionID, c, observedEvent{kind: protocol.EventUserTextInput, active: active}) {
				s.setDir(active.SessionID, p.Directory)
				if s.cfg.OnActive != nil {
					s.cfg.OnActive(active, c.agent, hostOf(c))
				}
			}
		}
	case protocol.EventAgentToolCall:
		if ok, reason := s.evaluateSelectedConn(c); !ok {
			s.recordGateDenial(c, env, reason)
			return
		}
		var p protocol.ActiveToolDetail
		if detail.Parse(&p) == nil {
			active := protocol.ActivePayload{SessionID: env.SessionID, SessionName: env.SessionName, ToolName: p.ToolName, Model: p.Model, Directory: p.Directory, ParentSessionID: protocol.DirectParent(p.ParentSessionID, p.ParentID, nil), UpdatedAt: p.UpdatedAt, Tool: true, ProjectName: env.ProjectName}
			if s.observe(active.SessionID, c, observedEvent{kind: protocol.EventAgentToolCall, active: active}) {
				s.setDir(active.SessionID, p.Directory)
				if s.cfg.OnActive != nil {
					s.cfg.OnActive(active, c.agent, hostOf(c))
				}
			}
		}
	case protocol.EventAgentTextOutput:
		if ok, reason := s.evaluateSelectedConn(c); !ok {
			s.recordGateDenial(c, env, reason)
			return
		}
		var p protocol.ActiveTextDetail
		if detail.Parse(&p) == nil {
			active := protocol.ActivePayload{SessionID: env.SessionID, SessionName: env.SessionName, Model: p.Model, Directory: p.Directory, ParentSessionID: protocol.DirectParent(p.ParentSessionID, p.ParentID, nil), UpdatedAt: p.UpdatedAt, ProjectName: env.ProjectName}
			if s.observe(active.SessionID, c, observedEvent{kind: protocol.EventAgentTextOutput, active: active}) {
				s.setDir(active.SessionID, p.Directory)
				if s.cfg.OnActive != nil {
					s.cfg.OnActive(active, c.agent, hostOf(c))
				}
			}
		}
	case protocol.EventAgentSystemInfo:
		if ok, reason := s.evaluateSelectedConn(c); !ok {
			s.recordGateDenial(c, env, reason)
			return
		}
		var p protocol.AgentSystemInfoDetail
		if detail.Parse(&p) == nil {
			// Log-only system notice (failed turn / provider error): it rides
			// the observed-event pipeline so the session log shows it, but the
			// payload carries System=true — the canvas must not treat it as
			// activity (no quiet-clock refresh, no reminder-count reset).
			active := protocol.ActivePayload{SessionID: env.SessionID, SessionName: env.SessionName, Directory: p.Directory, System: true, Reason: p.Reason, Message: p.Message, ProjectName: env.ProjectName}
			if s.observe(active.SessionID, c, observedEvent{kind: protocol.EventAgentSystemInfo, active: active}) {
				s.setDir(active.SessionID, p.Directory)
				if s.cfg.OnActive != nil {
					s.cfg.OnActive(active, c.agent, hostOf(c))
				}
			}
		}
	case protocol.EventSessionAbort:
		if ok, reason := s.evaluateSelectedConn(c); !ok {
			s.recordGateDenial(c, env, reason)
			return
		}
		var p protocol.AbortDetail
		if detail.Parse(&p) == nil {
			abort := protocol.AbortEventPayload{SessionID: env.SessionID, Directory: p.Directory, Agent: c.agent, HostID: string(hostOf(c))}
			if s.observe(abort.SessionID, c, observedEvent{kind: protocol.EventSessionAbort, abort: abort}) {
				s.setDir(abort.SessionID, p.Directory)
				if s.cfg.OnAbort != nil {
					s.cfg.OnAbort(abort)
				}
			}
		}
	case protocol.EventSessionIdle:
		if ok, reason := s.evaluateSelectedConn(c); !ok {
			s.recordGateDenial(c, env, reason)
			return
		}
		var p protocol.IdleDetail
		if detail.Parse(&p) == nil {
			idle := protocol.IdleEventPayload{SessionID: env.SessionID, Directory: p.Directory}
			if s.observe(idle.SessionID, c, observedEvent{kind: protocol.EventSessionIdle, idle: idle}) {
				s.setDir(idle.SessionID, p.Directory)
				if s.cfg.OnIdle != nil {
					s.cfg.OnIdle(idle)
				}
			}
		}
	case protocol.EventSessionDeleted:
		if ok, reason := s.evaluateSelectedConn(c); !ok {
			s.recordGateDenial(c, env, reason)
			return
		}
		var p protocol.DeletedDetail
		if detail.Parse(&p) == nil {
			deleted := protocol.DeletedEventPayload{SessionID: env.SessionID, Directory: p.Directory}
			if s.observe(deleted.SessionID, c, observedEvent{kind: protocol.EventSessionDeleted, deleted: deleted}) {
				s.setDir(deleted.SessionID, p.Directory)
				if s.cfg.OnDeleted != nil {
					s.cfg.OnDeleted(deleted)
				}
			}
		}
	case protocol.EventUserCommand:
		if ok, reason := s.evaluateSelectedConn(c); !ok {
			s.recordGateDenial(c, env, reason)
			return
		}
		var p protocol.CommandDetail
		if detail.Parse(&p) == nil {
			command := protocol.CommandPayload{SessionID: env.SessionID, Command: p.Command, Args: strings.Join(p.Args, " "), Directory: p.Directory, ParentSessionID: protocol.DirectParent(p.ParentSessionID, p.ParentID, p.Ancestors)}
			if s.observe(command.SessionID, c, observedEvent{kind: protocol.EventUserCommand, command: command}) {
				s.setDir(command.SessionID, p.Directory)
				if s.cfg.OnCommand != nil {
					s.cfg.OnCommand(command)
				}
			}
		}
	case protocol.EventBossQuiet:
		if ok, reason := s.evaluateSelectedConn(c); !ok {
			s.recordGateDenial(c, env, reason)
			return
		}
		var p protocol.BossQuietDetail
		if detail.Parse(&p) == nil {
			boss := protocol.BossToolPayload{SessionID: env.SessionID, Minutes: p.Minutes, Agent: c.agent, HostID: string(hostOf(c))}
			if s.observe(boss.SessionID, c, observedEvent{kind: protocol.EventBossQuiet, boss: boss}) {
				s.setDir(boss.SessionID, p.Directory)
				if s.cfg.OnBoss != nil {
					s.cfg.OnBoss(boss)
				}
			}
		}
	case protocol.EventBossStop:
		if ok, reason := s.evaluateSelectedConn(c); !ok {
			s.recordGateDenial(c, env, reason)
			return
		}
		var p protocol.BossStopDetail
		if detail.Parse(&p) == nil {
			bossStop := protocol.BossStopToolPayload{SessionID: env.SessionID, Directory: p.Directory, Worktree: p.Worktree, Agent: c.agent, HostID: string(hostOf(c))}
			if s.observe(bossStop.SessionID, c, observedEvent{kind: protocol.EventBossStop, bossStop: bossStop}) {
				s.setDir(bossStop.SessionID, p.Directory)
				if s.cfg.OnBossStop != nil {
					s.cfg.OnBossStop(bossStop)
				}
			}
			// boss_stop 必须回 ack：统一信封 ack（taskType=boss_stop，requestID 回填原值）。
			if p.RequestID != "" {
				s.sendAck(c, protocol.EventBossStop, p.RequestID, env.SessionID, nil)
			}
		}
	case protocol.EventBossProgress:
		// Progress frames are per-session by nature and never change which
		// connection is selected, so they are accepted from ANY connected
		// eye: an unselected process/host reporting 100% must still stop its
		// session instead of being silently dropped at the selection gate.
		var p protocol.BossProgressDetail
		if detail.Parse(&p) == nil {
			s.setDir(env.SessionID, p.Directory)
			if s.cfg.OnBossProgress != nil {
				s.cfg.OnBossProgress(protocol.BossProgressToolPayload{SessionID: env.SessionID, ProgressPercent: p.ProgressPercent, RemainingSeconds: p.RemainingSeconds, Directory: p.Directory, Worktree: p.Worktree, Agent: c.agent, HostID: string(hostOf(c))})
			}
		}
	case protocol.EventAck:
		var p protocol.AckDetail
		if detail.Parse(&p) == nil {
			s.handleAck(c, env, p)
		} else {
			_ = c.send(errorEnvelope("bad_ack", "ack detail decode failed"))
		}
	case protocol.EventDebug:
		// Diagnostic channel, no business state: debug capture (captureInbound
		// above) already recorded it. A debug frame may still carry a
		// requestID, in which case resolve any matching pending request.
		var p protocol.DebugInfoPayload
		if detail.Parse(&p) == nil && p.RequestID != "" {
			s.resolve(c, protocol.Envelope{Type: protocol.EventDebug, ID: p.RequestID})
		}
	case protocol.EventError:
		var p protocol.ErrorDetail
		if err := detail.Parse(&p); err == nil {
			errPayload := protocol.ErrorPayload{Code: p.Reason, Message: p.Message, Context: detail.Str("context")}
			// Resolve the pending request id so we can attribute the error to
			// the correct session in the activity log. ErrorPayload.Context is
			// the eye-supplied capability description ("capability send.message
			// is not supported by this host"), not a sessionID — using it as a
			// sessionID would record the entry against a non-existent session
			// and silently drop it from the UI.
			reqID := requestIDFromDetail(detail)
			errSessionID := s.pendingSessionID(reqID)
			detailText := fmt.Sprintf("命令执行失败：%s（%s）", errPayload.Message, errPayload.Code)
			if taskType := s.pendingTaskType(reqID); taskType != "" {
				detailText = fmt.Sprintf("命令执行失败：%s（%s，命令 %s）", errPayload.Message, errPayload.Code, taskType)
			}
			s.captureResult(c, errSessionID, protocol.EventError, debuglog.ResultFailure, detailText)
			if s.cfg.OnError != nil {
				s.cfg.OnError(errSessionID, errPayload)
			}
			if reqID != "" {
				// Correlate the pending request with the error reply. The
				// payload is carried so requestOnConn can decode the error
				// code/message for the caller. resolveError (not resolve) —
				// the selection gate must not swallow a direct answer.
				raw, _ := json.Marshal(errPayload)
				s.resolveError(c, reqID, protocol.Envelope{Type: protocol.EventError, ID: reqID, Payload: raw})
			}
		}
	default:
		_ = c.send(errorEnvelope("unknown_frame", env.Event.Type))
	}
}

// handleAck dispatches a unified `ack` event by its taskType: each ack pairs
// with the Center → Eye command whose type equals taskType and whose request
// id equals detail.requestID.
func (s *Server) handleAck(c *conn, env protocol.EventEnvelope, p protocol.AckDetail) {
	sessionID := p.SessionID()
	switch p.TaskType {
	case protocol.AckTaskSendMessage:
		if sessionID != "" || env.SessionID != "" {
			raw, _ := json.Marshal(p.Raw)
			var a protocol.SendMessageAckPayload
			_ = json.Unmarshal(raw, &a)
			if a.SessionID == "" {
				a.SessionID = env.SessionID
			}
			if a.TaskID == "" {
				a.TaskID = p.RequestID
			}
			s.captureResult(c, a.SessionID, protocol.FrameSendMessage, debuglog.ResultSuccess, fmt.Sprintf("配对插件 %s 已确认消息（类型 %s，任务 %s）", a.EyeInstanceID, a.Type, a.TaskID))
			if s.cfg.OnMessageReceipt != nil {
				s.cfg.OnMessageReceipt(a.SessionID, a.TaskID, a.Type, a.EyeInstanceID)
			}
		}
	case protocol.AckTaskAbort:
		raw, _ := json.Marshal(p.Raw)
		var a protocol.AbortAckPayload
		_ = json.Unmarshal(raw, &a)
		if a.SessionID == "" {
			a.SessionID = env.SessionID
		}
		s.captureResult(c, a.SessionID, protocol.FrameAbort, debuglog.ResultSuccess, fmt.Sprintf("配对插件 %s 已确认中止（请求 %s）", a.EyeInstanceID, a.RequestID))
		if s.cfg.OnAbortReceipt != nil {
			s.cfg.OnAbortReceipt(a.SessionID, a.RequestID, a.EyeInstanceID)
		}
	case protocol.AckTaskAgentMdSet:
		raw, _ := json.Marshal(p.Raw)
		var a protocol.AgentMdSetAckPayload
		_ = json.Unmarshal(raw, &a)
		s.captureResult(c, a.Path, protocol.FrameAgentMdSet, debuglog.ResultSuccess, fmt.Sprintf("插件 %s 已写入 Agent.MD（replaced=%v）", a.EyeInstanceID, a.Replaced))
		if s.cfg.OnAgentMdSetAck != nil {
			s.cfg.OnAgentMdSetAck(c.agent, a)
		}
	case protocol.AckTaskAgentMdCheck:
		raw, _ := json.Marshal(p.Raw)
		var a protocol.AgentMdCheckAckPayload
		_ = json.Unmarshal(raw, &a)
		s.captureResult(c, a.Path, protocol.FrameAgentMdCheck, debuglog.ResultSuccess, fmt.Sprintf("插件 %s 上报 Agent.MD 状态（missing=%v）", a.EyeInstanceID, a.Missing))
		if s.cfg.OnAgentMdCheckAck != nil {
			s.cfg.OnAgentMdCheckAck(c.agent, a)
		}
	case protocol.AckTaskOCSessionGet, protocol.AckTaskOCSessionList,
		protocol.AckTaskOCStatusGet, protocol.AckTaskOCAbort,
		protocol.AckTaskBossStop:
		// Query/diagnostic results resolve the pending request with the ack
		// detail as payload — the requester (RequestSessionGet/requestOnConn)
		// decodes the response data (session/statusObj) from it. Before the
		// unified-envelope migration the eye replied in a dedicated frame
		// type whose payload travelled untouched; after the migration the ack
		// detail must be carried explicitly or the response data is lost and
		// every query decodes to a null session.
		s.resolve(c, protocol.Envelope{Type: protocol.EventAck, ID: p.RequestID, Payload: p.Raw})
		return
	}
	if p.RequestID != "" {
		s.resolve(c, protocol.Envelope{Type: protocol.EventAck, ID: p.RequestID})
	}
}

// sendAck writes the unified `ack` envelope back to the eye for an EYE-initiated
// task (boss_stop): event.type=ack, event.status=success, and
// detail{taskType, requestID} echoing the values the eye sent. It must use the
// new envelope, not the old Center → Eye command envelope, because the EYE's
// transport only resolves its pending requests from new-format acks.
func (s *Server) sendAck(c *conn, taskType, requestID, sessionID string, extra map[string]any) {
	detail := map[string]any{"taskType": taskType, "requestID": requestID}
	if sessionID != "" {
		detail["sessionID"] = sessionID
	}
	for k, v := range extra {
		detail[k] = v
	}
	raw, _ := json.Marshal(detail)
	_ = c.sendUnified(protocol.EventEnvelope{
		Time:      time.Now().UnixMilli(),
		Host:      string(hostOf(c)),
		AgentType: c.agent,
		SessionID: sessionID,
		Event: protocol.Event{
			Type:   protocol.EventAck,
			Detail: raw,
			Status: protocol.StatusSuccess,
		},
	})
}

// registerPayloadFromDetail converts a unified `register` EventEnvelope into
// the internal RegisterPayload the app consumes. The envelope's host and
// agentType are authoritative; the detail carries the rest of the identity.
func registerPayloadFromDetail(agentType, host string, d protocol.RegisterDetail) protocol.RegisterPayload {
	return protocol.RegisterPayload{
		Token:           d.Token,
		Name:            d.Name,
		EyeInstanceID:   d.EyeInstanceID,
		HostID:          protocol.HostID(host),
		GroupingMode:    d.GroupingMode,
		AgentPID:        d.PID(),
		EyeStartedAtMs:  d.EyeStartedAtMs,
		EyeID:           d.EyeID,
		Agent:           agentType,
		Version:         d.Version,
		Project:         d.Project,
		Directory:       d.Directory,
		Worktree:        d.Worktree,
		ServerURL:       d.ServerURL,
		OpenCodeVersion: d.OpenCodeVersion,
		Abilities:       d.Abilities,
		Nonce:           d.Nonce,
		EyeProcessId:    d.EyeProcessId,
		ParentProcessId: d.ParentProcessId,
		StartedAtUnixMs: d.StartedAtUnixMs,
		AgentProcessPID: d.AgentProcessPID,
	}
}

// captureRejectedInbound records an envelope rejected by the read loop (missing
// required fields, or a legacy pre-migration frame) into the debug log.
func (s *Server) captureRejectedInbound(c *conn, env protocol.EventEnvelope, reason string) {
	s.logf("unified-envelope reject agent=%s eye=%s type=%s reason=%s",
		connAgent(c), connEyeID(c), env.Event.Type, reason)
	if s.cfg.DebugLog == nil {
		return
	}
	s.cfg.DebugLog.Append(debuglog.DebugEvent{
		TS:        time.Now().UnixMilli(),
		Direction: debuglog.DirIn,
		Agent:     connAgent(c),
		EyeID:     connEyeID(c),
		Event:     env.Event.Type,
		Kind:      debuglog.KindFrame,
		Detail:    reason,
	})
}

func (s *Server) isSelectedConn(c *conn) bool {
	ok, _ := s.evaluateSelectedConn(c)
	return ok
}

// evaluateSelectedConn returns whether the connection passes the selection
// gate plus a human-readable reason when it doesn't. The reason is logged
// once per denied inbound frame so the dispatch layer (and the debug log)
// can surface why a by_host workbuddy eye (PID=0) is rejected — without
// dropping the frame outright in fallback mode.
//
// A superseded connection — an older connection whose register.EyeID has been
// taken over by a newer connected connection — is denied first, exactly like a
// failed selection-gate check (reason superseded_eye). It stays open and
// registered on purpose: closing it would make the plugin reconnect in a
// ping-pong loop, while dropping its business frames is enough (see
// isSupersededConn).
//
// Fallback: when no process is explicitly selected (selected <= 0) but the
// eye is grouped under by_host with PID=0 (the WorkBuddy plugin shape), we
// still let the eye through. The dispatch layer will record the fact that
// the gate was bypassed so we can audit it.
func (s *Server) evaluateSelectedConn(c *conn) (bool, string) {
	if c == nil || c.register == nil {
		return false, "conn_or_register_nil"
	}
	if s.isSupersededConn(c) {
		return false, "superseded_eye"
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	agent := c.agent
	groupID := connectionGroupID(c)
	key := selectionKey(agent, groupID)

	// by_host selection is group-scoped — it survives individual MCP/EYE
	// child churn and must not pin one session child. The session pairing
	// arbitration below still records which concrete eye owns each session.
	if groupingMode(c) == protocol.GroupingModeByHost {
		selected := s.selectedProcess[key]
		if selected > 0 {
			return true, "by_host_group_selected"
		}
		if c.register.EyeProcessId == 0 && c.register.ParentProcessId == 0 {
			return true, "by_host_pid0_fallback"
		}
		return false, "no_host_selected"
	}

	// Identity match is primary for by_process — it survives across reconnects and is the
	// only stable selector for plugins that can't expose a meaningful one
	// (future hosts). When the user has selected a specific instance via the
	// UI we trust that pin.
	if id := s.selectedIdentity[key]; id != "" {
		if connIdentity(c) == id {
			return true, "identity_match"
		}
		// Identity pinned but this connection isn't it — fail fast so
		// foreign eyes can't impersonate a selected instance.
		return false, "identity_mismatch"
	}

	// No identity pin: fall back to the legacy PID selection.
	selected := s.selectedProcess[key]
	if selected <= 0 {
		return false, "no_process_selected"
	}
	if groupingMode(c) == protocol.GroupingModeByHost || connectionProcessPID(c) == selected {
		return true, ""
	}
	return false, "pid_mismatch"
}

// isSupersededConn reports whether a newer connected connection has taken over
// this connection's register.EyeID. Connections join s.active in registration
// order, so any later connected entry with the same EyeID supersedes the
// earlier one; only the newest may write. The superseded connection is neither
// closed nor unregistered (no reconnect ping-pong) — its business frames are
// dropped by the selection gate with reason superseded_eye instead.
func (s *Server) isSupersededConn(c *conn) bool {
	if c == nil || c.register == nil || c.register.EyeID == "" {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	seen := false
	for _, candidate := range s.active[c.agent] {
		if candidate == c {
			seen = true
			continue
		}
		if !seen || candidate == nil || candidate.register == nil {
			continue
		}
		if candidate.register.EyeID == c.register.EyeID {
			return true
		}
	}
	return false
}

// recordGateDenial writes a single audit line to the runtime log and
// stamps the gate reason onto the inbound debug event's detail field so
// both the terminal log and the debug console show why a frame was
// rejected. Idempotent enough for the call site: the caller always
// returns immediately after, so a duplicate log per second is fine.
func (s *Server) recordGateDenial(c *conn, env protocol.EventEnvelope, reason string) {
	if c == nil || c.register == nil {
		return
	}
	s.logf("gate-reject agent=%s eye=%s type=%s reason=%s",
		c.agent, string(c.register.EyeInstanceID), env.Event.Type, reason)
	if s.cfg.DebugLog != nil {
		s.cfg.DebugLog.Append(debuglog.DebugEvent{
			TS:        time.Now().UnixMilli(),
			Direction: debuglog.DirIn,
			Agent:     c.agent,
			EyeID:     connEyeID(c),
			Event:     env.Event.Type,
			Kind:      debuglog.KindFrame,
			Detail:    "selection-gate denied: " + reason,
		})
	}
}

// logf forwards to the configured Logger, falling back to a no-op when
// none is set. Lets the gate-audit log lines stay terse at every call
// site without nil checks.
func (s *Server) logf(format string, args ...interface{}) {
	if s.cfg.Logger != nil {
		s.cfg.Logger(format, args...)
	}
}

func connIdentity(c *conn) string {
	if c == nil || c.register == nil {
		return ""
	}
	if c.register.EyeInstanceID != "" {
		return c.register.EyeInstanceID
	}
	return string(c.register.EyeID)
}

func selectionKey(agent, location string) string { return agent + "\x00" + normalizeLocation(location) }

func groupingMode(c *conn) protocol.GroupingMode {
	if c != nil && c.register != nil && c.register.GroupingMode != "" {
		return c.register.GroupingMode
	}
	return protocol.GroupingModeForAgent(c.agent)
}

// hostOf returns the host a connection registered from, or "" for a
// connection that never completed registration.
func hostOf(c *conn) protocol.HostID {
	if c == nil || c.register == nil {
		return ""
	}
	return c.register.HostID
}

func connectionGroupID(c *conn) string {
	if c == nil || c.register == nil || c.register.HostID == "" {
		return normalizeLocation(c.location)
	}
	return string(c.register.HostID)
}

func groupingModeForList(eyes []EyeSummary) protocol.GroupingMode {
	if len(eyes) == 0 {
		return protocol.GroupingModeByProcess
	}
	return eyes[0].GroupingMode
}

func summaryEyeID(register *protocol.RegisterPayload) string {
	if register.EyeID != "" {
		return string(register.EyeID)
	}
	return register.EyeInstanceID
}

func normalizeRegistrationGrouping(p protocol.RegisterPayload) protocol.RegisterPayload {
	// The eye's declared grouping mode wins; the agent policy is only a
	// fallback for eyes that do not declare one. This is what lets modern
	// by_host bundles flip opencode to host aggregation without a policy
	// change, while old by_process bundles keep working as before.
	if p.GroupingMode == "" {
		p.GroupingMode = protocol.GroupingModeForAgent(p.Agent)
	}
	return p
}

func normalizeLocation(location string) string {
	if location == "" {
		return "local"
	}
	return location
}

func locationLabel(location string) string {
	if normalizeLocation(location) == "local" {
		return "Local"
	}
	return "LAN"
}

func locationFromRemoteAddr(remoteAddr string) string {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		host = remoteAddr
	}
	ip := net.ParseIP(host)
	if ip == nil || ip.IsLoopback() {
		return "local"
	}
	return "lan:" + host
}

// requestIDFromDetail reads the requestID field from an event detail map (used
// by error/debug details, which carry correlation without a top-level id).
func requestIDFromDetail(d protocol.Detail) string {
	return d.Str("requestID")
}

// handleRegister validates a register payload, replies with welcome, and notifies.
func (s *Server) handleRegister(c *conn, p protocol.RegisterPayload) {
	// (Auth gate removed: the shared token only filtered same-host
	// processes that could read ~/.openboss/central-token anyway, so the
	// "no cross-talk" guarantee it promised was illusory. Identity is now
	// established via the agent name + stable EyeInstanceID handled by
	// the policy gate and the selection gate below.)
	// Identity/version gate: Center holds the compatibility policy alone
	// (compiled into the binary), so a plugin cannot talk its way past it.
	// First the name must exactly match the policy's; then the version must
	// not fall below the policy's minimum. Either failure is refused exactly
	// like an auth rejection — never active, never welcomed, never OnRegister.
	if s.cfg.Policy != nil {
		if p.Name != s.cfg.Policy.Name {
			detail := fmt.Sprintf("plugin name mismatch: got %s want %s", p.Name, s.cfg.Policy.Name)
			_ = c.send(errorEnvelope("identity.mismatch", detail))
			s.captureVersionGate(c, p, "identity.mismatch", detail)
			_ = c.close()
			return
		}
		version, ok := pluginpolicy.ParseVersion(p.Version)
		if !ok {
			detail := fmt.Sprintf("plugin version %s is not a valid x.y.z version", p.Version)
			_ = c.send(errorEnvelope("version.incompatible", detail))
			s.captureVersionGate(c, p, "version.incompatible", detail)
			_ = c.close()
			return
		}
		if pluginpolicy.Compare(version, s.cfg.Policy.MinCompatible) < 0 {
			detail := fmt.Sprintf("plugin version %s below minCompatible %s", p.Version, s.cfg.Policy.MinCompatible)
			_ = c.send(errorEnvelope("version.incompatible", detail))
			s.captureVersionGate(c, p, "version.incompatible", detail)
			_ = c.close()
			return
		}
	}
	if p.Agent == "" {
		_ = c.send(errorEnvelope("bad_register", "agent is required"))
		return
	}
	p = normalizeRegistrationGrouping(p)
	if p.EyeID == "" && p.HostID != "" && p.AgentPID > 0 && p.EyeStartedAtMs > 0 {
		p.EyeID = protocol.DeriveEyeID(protocol.EyeIdentity{
			HostID: p.HostID, AgentPID: p.AgentPID, EyeStartedAtMs: p.EyeStartedAtMs,
		})
	}
	if p.EyeInstanceID == "" {
		p.EyeInstanceID = string(p.EyeID)
	}
	if p.EyeInstanceID == "" {
		p.EyeInstanceID = p.Agent + ":" + p.Directory
	}

	s.mu.Lock()
	c.name = eyeName(p)
	c.agent = p.Agent
	c.register = &p
	s.active[p.Agent] = append(s.active[p.Agent], c)
	s.mu.Unlock()
	s.rebindPairedEye(c)

	if err := c.send(protocol.Envelope{
		Type:    protocol.FrameWelcome,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.WelcomePayload{}),
	}); err != nil {
		return
	}
	if s.cfg.OnRegister != nil {
		s.cfg.OnRegister(p)
	}
}

// eyeName builds the display label shown on the TUI eyes page.
func eyeName(p protocol.RegisterPayload) string {
	if p.Project != "" {
		return fmt.Sprintf("%s (%s)", p.Project, p.EyeInstanceID)
	}
	return p.EyeInstanceID
}

// RequestSessionGet asks a specific agent's eye for a single session by ID.
// When a workspace eye is known to serve the session (a pairing/observation
// record exists, or the session's workspace directory matches a connected
// eye's registered directory) the query is pinned to that exact eye, so a
// same-host eye bound to a different workspace cannot answer out-of-turn
// with a null session and fake a not_found (multi-workspace race). Without
// any record the legacy broadcast selection is kept. The agent routes the
// request to the right eye; when empty it falls back to the legacy
// single-eye selection.
func (s *Server) RequestSessionGet(ctx context.Context, agent, id string) (*protocol.OCSession, error) {
	env, _, err := s.requestSessionGetEnv(ctx, agent, id)
	if err != nil {
		return nil, err
	}
	return decodeSessionGetEnv(env)
}

// requestSessionGetEnv performs the agent-scoped query and returns the raw
// reply envelope plus the eyeID of the connection that answered it ("" for a
// broadcast winner, whose identity Center does not learn), leaving the "is this
// answer authoritative?" decision to the caller (see sessionAnswer).
func (s *Server) requestSessionGetEnv(ctx context.Context, agent, id string) (protocol.Envelope, string, error) {
	reqID := uuid.NewString()
	payload := protocol.OCRequestGetSession{
		RequestID: reqID,
		SessionID: id,
	}
	if target := s.sessionQueryTarget(agent, id); target != nil {
		env, err := s.requestOnConn(ctx, target, reqID, id, protocol.FrameOCSessionGet, payload)
		if err == nil {
			return env, connEyeID(target), nil
		}
		// The pinned eye is gone or not answering (disconnect race, eye
		// restart): fall through to the broadcast path rather than rippling
		// a transient poll error into the sheet.
	}
	env, err := s.requestTo(ctx, agent, reqID, protocol.FrameOCSessionGet, payload)
	return env, "", err
}

// RequestSessionGetForHost asks a session's eye for a single session by ID.
// The session's recorded owner eye (the eyeID stamped on its frames and kept on
// the Session Sheet) is authoritative: the query goes to that ONE eye and its
// answer — including a capability error and a null session — is final. The
// owner is looked up with the owner-lookup policy (exact identity, 1s retries,
// then the same-process project-slot fallback). Only when no owner eye is
// recorded (a session that never reported an eyeID) does the legacy resolution
// run: the eye registered on host, then RequestSessionGet's agent-scoped path
// (paired eye → directory match → broadcast). A null session from that fallback
// is authoritative only when an eye on the session's own host answered it;
// with no connected eye on the host at all the answer surfaces as
// ErrOwnerUnreachable, never as a not_found.
//
// host/agent/sessionID are the sheet's identity triple: two hosts running the
// same agent can legitimately carry the same session ID, so an owner pin is
// only used when it matches the requested host and agent.
func (s *Server) RequestSessionGetForHost(ctx context.Context, host, agent, id string) (*protocol.OCSession, error) {
	ownerEyeID := s.recordedSessionEye(id)
	if target := s.sessionOwnerTarget(ctx, host, agent, id); target != nil {
		reqID := uuid.NewString()
		payload := protocol.OCRequestGetSession{
			RequestID: reqID,
			SessionID: id,
		}
		env, err := s.requestOnConn(ctx, target, reqID, id, protocol.FrameOCSessionGet, payload)
		if err == nil {
			return s.sessionAnswer(id, connEyeID(target), ownerEyeID, env)
		}
		if !retryableRequestErr(err) {
			// The owning eye answered (a capability error is its verdict, not a
			// transport blip): never re-ask another eye for the same session.
			return nil, err
		}
		// Send failure / timeout on the pinned owner (disconnect race, eye
		// restart): fall through to the host/agent-scoped path rather than
		// rippling a transient query error into the sheet.
	}
	if host != "" {
		if target := s.hostPinnedTarget(host, agent); target != nil {
			reqID := uuid.NewString()
			payload := protocol.OCRequestGetSession{
				RequestID: reqID,
				SessionID: id,
			}
			env, err := s.requestOnConn(ctx, target, reqID, id, protocol.FrameOCSessionGet, payload)
			if err == nil {
				return s.sessionAnswer(id, connEyeID(target), ownerEyeID, env)
			}
			// The pinned eye is gone or not answering (disconnect race, eye
			// restart): fall through to the agent-scoped path rather than
			// rippling a transient query error into the sheet.
		}
	}
	env, answeringEyeID, err := s.requestSessionGetEnv(ctx, agent, id)
	if err != nil {
		return nil, err
	}
	session, err := s.sessionAnswer(id, answeringEyeID, ownerEyeID, env)
	if err != nil {
		return nil, err
	}
	if session == nil && host != "" {
		// The answer came from the fallback path, and hostPinnedTarget found no
		// connected eye on the session's host — so the responder cannot be that
		// host's eye (sessionOwnerTarget is host-filtered and hostPinnedTarget
		// already ran). A null from an eye that cannot serve the session is not
		// a "not found": surface it as unreachable so the caller keeps the
		// session and retries later, instead of letting a foreign host's
		// fallback answer start the deletion path.
		return nil, ErrOwnerUnreachable
	}
	return session, nil
}

// sessionAnswer decodes a session poll reply and decides whether its verdict is
// authoritative. A found session is usable regardless of who answered. A NULL
// session counts as "not found" only when it comes from the session's recorded
// owner eye (or when no owner is recorded at all, keeping the legacy
// behaviour); any other responder — a fallback eye, or a broadcast winner — may
// simply not serve the session, and reading its null as not-found is what
// deleted live sessions. The same-process fallback binding (bindFallbackEye)
// only differs by project slot, so its null is not authoritative either.
// Those answers surface as ErrOwnerUnreachable so the caller keeps the
// session's state and retries later.
//
// A non-owner answer that DOES carry a session is usable for delivery, but its
// project facts are dropped: the responder may be a same-process eye of another
// project slot, and its idea of the session's project is that slot's, not the
// session's own. The sheet keeps the session's own project (the drawn poll
// chain writes Project only when the answer carries one), so a fallback answer
// can never re-group a session under a foreign project.
func (s *Server) sessionAnswer(sessionID, answeringEyeID, ownerEyeID string, env protocol.Envelope) (*protocol.OCSession, error) {
	session, err := decodeSessionGetEnv(env)
	if err != nil {
		return nil, err
	}
	nonOwner := ownerEyeID != "" && (answeringEyeID != ownerEyeID || s.isFallbackSessionEye(sessionID))
	if session == nil {
		if nonOwner {
			return nil, ErrOwnerUnreachable
		}
		return nil, nil
	}
	if nonOwner {
		session.Project = ""
		session.ProjectName = ""
	}
	return session, nil
}

// recordedSessionEye returns the session's recorded owner eye ("" when none is
// recorded, e.g. for sessions that predate the eyeID field).
func (s *Server) recordedSessionEye(sessionID string) string {
	if s.cfg.SessionEye == nil {
		return ""
	}
	return s.cfg.SessionEye(sessionID)
}

// ErrOwnerUnreachable reports that a session's answer came from an eye other
// than its recorded owner (the owner is disconnected or did not answer), so a
// "not found" verdict cannot be trusted. Callers keep the session's current
// state and retry later.
var ErrOwnerUnreachable = errors.New("wsserver: session owner eye did not answer; fallback answer is not authoritative")

// sessionOwnerTarget resolves the single eye that owns a session, filtered by
// the sheet's identity triple (host/agent) so a same-ID session on another
// machine is never served by the wrong eye. The recorded owner eye (the eyeID
// the reporting eye stamped on its frames, kept on the Session Sheet) is the
// authoritative key, resolved with the owner-lookup policy — exact identity
// with the 1s retry window, then the same-process project-slot fallback. Only
// when no owner eye is recorded (or none can be served) does the legacy
// pairing/attribution resolution run. Nil when neither names a matching eye —
// callers then fall back to host/agent scope.
func (s *Server) sessionOwnerTarget(ctx context.Context, host, agent, id string) *conn {
	if eyeID := s.recordedSessionEye(id); eyeID != "" {
		if c := s.resolveRecordedEye(ctx, id, eyeID, agent, host); c != nil {
			return c
		}
	}
	target := s.resolveLegacySendTarget(id, s.sessionAgentResolved(id))
	if target == nil || target.register == nil {
		return nil
	}
	if agent != "" && target.agent != agent {
		return nil
	}
	if host != "" && string(target.register.HostID) != host {
		return nil
	}
	return target
}

// connByEyeID returns the connected eye registered with this exact identity,
// preferring the newest registration when a process re-registered with the same
// eyeID (the superseded connection can no longer serve session requests). An
// empty agent scans every agent's connections.
func (s *Server) connByEyeID(agent, eyeID string) *conn {
	if eyeID == "" {
		return nil
	}
	s.mu.RLock()
	var candidates []*conn
	if agent == "" {
		for _, list := range s.active {
			for _, c := range list {
				if c != nil && c.register != nil && string(c.register.EyeID) == eyeID {
					candidates = append(candidates, c)
				}
			}
		}
	} else {
		for _, c := range s.active[agent] {
			if c != nil && c.register != nil && string(c.register.EyeID) == eyeID {
				candidates = append(candidates, c)
			}
		}
	}
	s.mu.RUnlock()
	// Newest first: a process that re-registered with the same eyeID leaves the
	// superseded connection behind, and only the newest one can serve requests.
	for i := len(candidates) - 1; i >= 0; i-- {
		if s.isConnected(candidates[i]) {
			return candidates[i]
		}
	}
	return nil
}

// retryableRequestErr reports whether a correlated request failed for a
// transport reason (send failure, timeout, cancellation) rather than because
// the peer answered with an error frame. Transport failures may be retried
// against another eye; a delivered answer may not.
func retryableRequestErr(err error) bool {
	return errors.Is(err, errRequestSend) ||
		errors.Is(err, context.DeadlineExceeded) ||
		errors.Is(err, context.Canceled)
}

// hostPinnedTarget returns a connected eye of agent registered on host,
// preferring the process the UI selected for that agent/host group. The
// candidate scan runs under the server lock; isConnected/isSelectedConn take
// the lock themselves, so they are evaluated after it is released.
func (s *Server) hostPinnedTarget(host, agent string) *conn {
	s.mu.RLock()
	candidates := make([]*conn, 0, len(s.active[agent]))
	for _, c := range s.active[agent] {
		if c != nil && c.register != nil && string(c.register.HostID) == host {
			candidates = append(candidates, c)
		}
	}
	s.mu.RUnlock()
	var fallback *conn
	for _, c := range candidates {
		if !s.isConnected(c) {
			continue
		}
		if s.isSelectedConn(c) {
			return c
		}
		if fallback == nil {
			fallback = c
		}
	}
	return fallback
}

func decodeSessionGetEnv(env protocol.Envelope) (*protocol.OCSession, error) {
	var p protocol.OCSessionPayload
	if err := decode(env, &p); err != nil {
		return nil, err
	}
	return p.Session, nil
}

// sessionQueryTarget resolves the exact eye that should answer a session
// query. Priority: the eye the session last communicated with (pairing
// observation, which exists regardless of the pair-mode switch), then the
// eye whose registered workspace directory matches the session's recorded
// directory. Both scans are restricted to the session's agent — a foreign
// agent's eye is never allowed to answer. Nil when no reliable target
// exists (no record, no directory, nothing connected), in which case the
// caller falls back to the legacy broadcast.
func (s *Server) sessionQueryTarget(agent, sessionID string) *conn {
	s.pairedEyeMu.Lock()
	state := s.pairedEyeStates[sessionID]
	sessionDir := s.sessionDir[sessionID]
	s.pairedEyeMu.Unlock()

	// 1) The eye the session last talked to, when it is still connected.
	if state != nil && state.pairedEye != nil && s.isConnected(state.pairedEye) && state.pairedEye.agent == agent {
		return state.pairedEye
	}

	// 2) An eye whose workspace directory matches the session's directory.
	if sessionDir != "" {
		if c := s.eyeByDirectory(agent, sessionDir); c != nil {
			return c
		}
	}
	return nil
}

// eyeByDirectory returns a connected selected eye of the agent whose
// registered workspace directory equals dir. Callers fall back to broadcast
// when no match exists. Candidates are collected under the read lock and the
// selection check runs after release: evaluateSelectedConn takes the same
// lock, which must never be nested.
func (s *Server) eyeByDirectory(agent, dir string) *conn {
	s.mu.RLock()
	var candidates []*conn
	for _, c := range s.active[agent] {
		if c == nil || c.register == nil || c.register.Directory != dir {
			continue
		}
		candidates = append(candidates, c)
	}
	s.mu.RUnlock()
	for _, c := range candidates {
		if s.isSelectedConn(c) {
			return c
		}
	}
	return nil
}

// request sends a correlated frame and waits for the matching response.
func (s *Server) request(ctx context.Context, reqID, frameType string, payload any) (protocol.Envelope, error) {
	return s.requestTo(ctx, "", reqID, frameType, payload)
}

// requestTo sends a correlated frame to one agent's eye (empty agent uses
// the legacy single-eye selection) and waits for the matching response.
func (s *Server) requestTo(ctx context.Context, agent, reqID, frameType string, payload any) (protocol.Envelope, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return protocol.Envelope{}, fmt.Errorf("wsserver: encode %s payload: %w", frameType, err)
	}

	ch := make(chan protocol.Envelope, 1)
	s.mu.Lock()
	s.pending[reqID] = pendingRequest{ch: ch}
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.pending, reqID)
		s.mu.Unlock()
	}()

	if err := s.sendEnvelopeTo(agent, protocol.Envelope{
		Type:    frameType,
		ID:      reqID,
		TS:      protocol.Now(),
		Payload: raw,
	}); err != nil {
		return protocol.Envelope{}, err
	}

	select {
	case env := <-ch:
		return env, nil
	case <-ctx.Done():
		s.captureResult(nil, payloadSessionID(raw), frameType, debuglog.ResultTimeout, "等待命令响应超时")
		return protocol.Envelope{}, ctx.Err()
	}
}

// resolve hands a response frame to the goroutine waiting on its request ID.
func (s *Server) resolve(c *conn, env protocol.Envelope) {
	reqID := env.ID
	if reqID == "" {
		// Fall back to the requestID carried inside the payload.
		var probe struct {
			RequestID string `json:"requestID"`
		}
		if err := json.Unmarshal(env.Payload, &probe); err == nil {
			reqID = probe.RequestID
		}
	}
	if reqID == "" {
		return
	}
	s.mu.RLock()
	pending, ok := s.pending[reqID]
	s.mu.RUnlock()
	// pending.conn is nil for requests broadcast to a process's eyes
	// (requestTo sends to every conn of the selected PID); the selected-conn
	// check below is the real guard. A pinned conn (set by precise routing)
	// must still match exactly.
	if !ok || (pending.conn != nil && pending.conn != c) || !s.isSelectedConn(c) {
		return
	}
	select {
	case pending.ch <- env:
	default:
	}
}

// resolveError delivers an error reply to the waiting request, skipping the
// selection gate. The EventError dispatch runs ungated (error frames are
// diagnostic, not business state), so a reply from a live-but-unselected eye
// must still reach its waiter — otherwise the dispatch's attributed failure
// row is followed by a false "等待命令响应超时" row and the caller records a
// timeout though the eye actually answered. The conn-pin check (a pinned
// request may only be resolved by the conn it was sent on) is kept.
func (s *Server) resolveError(c *conn, reqID string, env protocol.Envelope) {
	if reqID == "" {
		return
	}
	s.mu.RLock()
	pending, ok := s.pending[reqID]
	s.mu.RUnlock()
	if !ok || (pending.conn != nil && pending.conn != c) {
		return
	}
	select {
	case pending.ch <- env:
	default:
	}
}

// pendingSessionID returns the sessionID stored on the pending request for
// the given envelope id, or "" when no matching pending request exists. It is
// used to attribute error frames to the right session in captureResult / the
// activity log: ErrorPayload.Context is a capability description, not a
// sessionID.
func (s *Server) pendingSessionID(envID string) string {
	if envID == "" {
		return ""
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.pending[envID].sessionID
}

// pendingTaskType returns the diagnostic command name stored on the pending
// request for the given envelope id, or "" when unknown. Used to name the
// failed command in error-frame activity records.
func (s *Server) pendingTaskType(envID string) string {
	if envID == "" {
		return ""
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.pending[envID].taskType
}

func (s *Server) failPending(c *conn, env protocol.Envelope) {
	s.mu.RLock()
	requests := make([]pendingRequest, 0)
	for _, pending := range s.pending {
		if c == nil || pending.conn == c {
			requests = append(requests, pending)
		}
	}
	s.mu.RUnlock()
	for _, pending := range requests {
		select {
		case pending.ch <- env:
		default:
		}
	}
}

// reapExpired terminates connections that have missed their heartbeat lease.
func (s *Server) reapExpired(ctx context.Context) {
	t := time.NewTicker(leaseTick)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-t.C:
			s.reapPairedEyes(now)
			s.mu.RLock()
			var expired []*conn
			for _, list := range s.active {
				for _, c := range list {
					if c.expired(now) {
						expired = append(expired, c)
					}
				}
			}
			s.mu.RUnlock()
			for _, c := range expired {
				s.dropConn(c, "heartbeat lease expired")
			}
		}
	}
}

// removeConnLocked removes a connection from its agent's slice. Caller must
// hold s.mu (write). If the removed connection was the last one of the
func (s *Server) removeConnLocked(c *conn) {
	list := s.active[c.agent]
	for i, cur := range list {
		if cur == c {
			s.active[c.agent] = append(list[:i], list[i+1:]...)
			break
		}
	}
	if len(s.active[c.agent]) == 0 {
		delete(s.active, c.agent)
		key := selectionKey(c.agent, connectionGroupID(c))
		delete(s.selectedProcess, key)
		delete(s.selectedIdentity, key)
		return
	}
	key := selectionKey(c.agent, connectionGroupID(c))
	selPID := s.selectedProcess[key]
	if selPID > 0 && !hasProcessInGroupLocked(s.active[c.agent], connectionGroupID(c), selPID) {
		delete(s.selectedProcess, key)
		delete(s.selectedIdentity, key)
	}
}

// dropConn closes a single registered connection and removes it from the map.
func (s *Server) dropConn(c *conn, reason string) {
	s.mu.Lock()
	if c.agent != "" {
		s.removeConnLocked(c)
	}
	s.mu.Unlock()
	s.clearPairedEye(c)
	_ = c.send(errorEnvelope("disconnect", reason))
	_ = c.close()
	if s.cfg.OnDisconnect != nil {
		s.cfg.OnDisconnect()
	}
}

// dropAll closes and clears every registered eye, notifying the app.
func (s *Server) dropAll(reason string) {
	s.mu.Lock()
	var conns []*conn
	for _, list := range s.active {
		conns = append(conns, list...)
	}
	s.active = make(map[string][]*conn)
	s.mu.Unlock()
	for _, c := range conns {
		_ = c.send(errorEnvelope("disconnect", reason))
		_ = c.close()
	}
	if len(conns) > 0 && s.cfg.OnDisconnect != nil {
		s.cfg.OnDisconnect()
	}
}

// decode unmarshals an envelope payload into out.
func decode(env protocol.Envelope, out any) error {
	if len(env.Payload) == 0 {
		return nil
	}
	if err := json.Unmarshal(env.Payload, out); err != nil {
		return fmt.Errorf("wsserver: decode %s payload: %w", env.Type, err)
	}
	return nil
}

// errorEnvelope builds a ready-to-send error frame.
func errorEnvelope(code, message string) protocol.Envelope {
	raw, err := json.Marshal(protocol.ErrorPayload{Code: code, Message: message})
	if err != nil {
		raw = []byte(`{"code":"internal","message":"encode failed"}`)
	}
	return protocol.Envelope{Type: protocol.FrameError, TS: protocol.Now(), Payload: raw}
}

// mustMarshal encodes a payload into raw JSON. The payload types are all
// simple structs so a marshal error is treated as a programming bug.
func mustMarshal(v any) json.RawMessage {
	raw, err := json.Marshal(v)
	if err != nil {
		return json.RawMessage(`{}`)
	}
	return raw
}

// withCORS wraps h and stamps CORS headers for local-origin browsers only.
// Remote websites are refused so a malicious page cannot drive local /api
// endpoints (install, restart, etc.). Non-browser clients (curl, eye)
// omit the Origin header and pass through unrestricted.
func withCORS(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if origin := r.Header.Get("Origin"); isLocalOrigin(origin) {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		h.ServeHTTP(w, r)
	})
}

// isLocalOrigin reports whether origin is a browser origin on the local
// machine (loopback or localhost on any port). Empty origin means a
// non-browser request (curl, Node eye) — always allowed.
func isLocalOrigin(origin string) bool {
	if origin == "" {
		return true
	}
	for _, prefix := range []string{
		"http://127.0.0.1:",
		"http://localhost:",
		"http://[::1]:",
	} {
		if strings.HasPrefix(origin, prefix) {
			return true
		}
	}
	return false
}

// agentMarker returns a substring that distinguishes a session-scoped eye
// directory from a host/MCP-parent eye directory for an agent. WorkBuddy
// spawns one eye per session under its own workspace dir; the host eye
// lives under a temp CLI-host dir and cannot reliably reach the control plane.
func agentMarker(agent string) string {
	switch agent {
	case "workbuddy":
		return "WorkBuddy"
	default:
		return ""
	}
}
