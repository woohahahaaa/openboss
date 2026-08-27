// Package wsserver implements the WOGO Central WebSocket endpoint that Bridge
// connects to. Exactly one bridge connection is served at a time: when a second
// bridge registers, the duplicate is recorded so the app can surface the
// design-mandated error page.
//
// The server also serves request/response correlation for the Central → Bridge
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
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"

	"github.com/woohahahaaa/wogo/central/internal/activitylog"
	"github.com/woohahahaaa/wogo/central/internal/debuglog"
	"github.com/woohahahaaa/wogo/central/internal/pluginpolicy"
	"github.com/woohahahaaa/wogo/central/internal/port"
	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

const (
	// bridgePath is the only accepted upgrade path.
	bridgePath = "/bridge"
	// heartbeatLease is how long a connection may stay silent before it is reaped.
	heartbeatLease = 30 * time.Second
	// leaseTick is how often the reaper checks the lease.
	leaseTick = 5 * time.Second
	// writeTimeout bounds a single frame write.
	writeTimeout = 10 * time.Second
	// shutdownTimeout bounds the graceful HTTP shutdown.
	shutdownTimeout = 5 * time.Second
)

// ErrNoBridge is returned when an operation needs a bridge but none is connected.
var ErrNoBridge = errors.New("wsserver: no bridge connected")

var errRequestSend = errors.New("wsserver: request send failed")

// Config carries the listen port and the event callbacks the app installs.
// Every callback is optional; nil callbacks are skipped.
type Config struct {
	// Port is the TCP port to listen on; 0 allocates a free loopback port.
	Port int
	// ListenAddr, when non-empty, overrides Port: the server binds this full
	// "host:port" address (e.g. "0.0.0.0:28003") instead of a loopback port.
	// This lets the app expose the web front-end and /api beyond localhost.
	ListenAddr string
	// OnRegister fires after a bridge completes registration.
	OnRegister func(protocol.RegisterPayload)
	// OnUnregister fires when a bridge explicitly unregisters.
	OnUnregister func(protocol.UnregisterPayload)
	// OnActive fires for every observed session activity event. The second
	// argument is the agent software name of the reporting bridge.
	OnActive func(protocol.ActivePayload, string)
	// OnPause fires when a session reports itself paused.
	OnPause func(protocol.PausePayload)
	// OnAbort fires when Bridge observes a native session interruption.
	OnAbort func(protocol.AbortEventPayload)
	// OnIdle fires when Bridge observes a completed session run waiting for input.
	OnIdle func(protocol.IdleEventPayload)
	// OnDeleted fires when Bridge observes that the Agent deleted a session.
	OnDeleted func(protocol.DeletedEventPayload)
	// OnCommand fires for user-typed slash-command invocations.
	OnCommand func(protocol.CommandPayload)
	// OnSessionInfo fires when the bridge reports a session's title. Unlike
	// stateful events it is accepted from any connected bridge: a name is a
	// fact about the session, not about the process being monitored.
	OnSessionInfo func(protocol.SessionInfoPayload)
	// OnBoss fires when the boss custom tool sets a quiet threshold.
	OnBoss func(protocol.BossToolPayload)
	// OnBossPause fires when the boss_pause custom tool is invoked.
	OnBossPause func(protocol.BossPauseToolPayload)
	// OnError fires for error frames reported by the bridge.
	OnError func(protocol.ErrorPayload)
	// OnRemindReceipt fires when Central receives a RemindAck from a bridge,
	// confirming it actually injected the reminder prompt. Fires once per ack,
	// not deduped, so a duplicate broadcast surfaces as multiple receipts.
	OnRemindReceipt func(sessionID, requestID, bridgeInstanceID string)
	// OnAbortReceipt fires when Central receives an AbortAck from a bridge,
	// confirming it actually executed the abort. Same non-deduping contract as
	// OnRemindReceipt.
	OnAbortReceipt func(sessionID, requestID, bridgeInstanceID string)
	// OnDuplicate fires when a second bridge of the same agent registers.
	OnDuplicate func(previous, incoming protocol.RegisterPayload)
	// OnDisconnect fires when a bridge connection is torn down.
	OnDisconnect               func()
	OwnerDisconnectDebounceSec int
	OwnerObservationStaleSec   int
	OnServingBridgeActivity    func(ServingBridgeActivity)

	// DebugLog, when non-nil, receives opt-in debug observations (EYE/Debug.md):
	// inbound EYE/Bridge frames, outbound command routing, and command
	// results/receipts/timeouts. The log's Append is non-blocking and capture
	// is disabled by default, so business handling is never changed or
	// deferred.
	DebugLog *debuglog.Log

	// AuthToken is the shared OpenBoss plugin auth token. When non-empty every
	// register frame must carry it (payload.token == AuthToken); a bridge that
	// registers without it or with a wrong one is rejected with an
	// "auth.rejected" error frame and its connection is closed before it ever
	// becomes active. Empty disables the check, keeping unconfigured servers
	// and existing tests byte-for-byte compatible.
	AuthToken string

	// Policy is the sealed plugin identity/version compatibility policy
	// (pluginpolicy). When non-nil every register frame is checked after the
	// auth gate: the payload name must exactly equal policy.Name and its
	// version must not be below policy.MinCompatible; a mismatch is refused
	// with an "identity.mismatch" or "version.incompatible" error frame and
	// the connection is closed before it ever becomes active. Nil disables the
	// check, keeping unconfigured servers and existing tests byte-for-byte
	// compatible.
	Policy *pluginpolicy.Policy
}

type ServingBridgeActivity struct {
	SessionID     string
	Action        string
	Result        string
	Detail        string
	ServingBridge activitylog.ServingBridgeSnapshot
}

// conn is a single live bridge connection.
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
	pause      protocol.PausePayload
	abort      protocol.AbortEventPayload
	idle       protocol.IdleEventPayload
	deleted    protocol.DeletedEventPayload
	command    protocol.CommandPayload
	boss       protocol.BossToolPayload
	bossPause  protocol.BossPauseToolPayload
}

type servingBridgeState struct {
	servingBridge           *conn
	servingBridgeObservedAt time.Time
	disconnectedAt          time.Time
	latestByBridge          map[*conn]observedEvent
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
		return ErrNoBridge
	}
	if err := c.ws.SetWriteDeadline(time.Now().Add(writeTimeout)); err != nil {
		return fmt.Errorf("wsserver: set write deadline: %w", err)
	}
	if err := c.ws.WriteJSON(env); err != nil {
		return fmt.Errorf("wsserver: write frame %s: %w", env.Type, err)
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

// Server is the WOGO Central WebSocket endpoint.
type Server struct {
	cfg      Config
	upgrader websocket.Upgrader

	mu       sync.RWMutex
	active   map[string][]*conn // agent name -> its bridge connections (one per workspace)
	dupCount int
	// selectedProcess holds the agent process PID (the bridge PID, since
	// bridges run in-process inside the agent) that the poller and other
	// subsystems should target, keyed by agent. 0 means no selection.
	selectedProcess map[string]int
	pending         map[string]pendingRequest
	boundPrt        int

	// servingBridgeMu guards sessionServingBridge: sessionID -> the bridge connection that
	// last reported activity for that session. Reminders/aborts are routed to
	// that single bridge so a multi-workspace process does not inject one
	// reminder N times (every workspace bridge shares the same session store).
	servingBridgeMu      sync.Mutex
	sessionServingBridge map[string]*conn
	// sessionDir records the workspace directory each session belongs to (from
	// the latest event frame), so a reminder can be routed to the exact bridge
	// that serves the session even when no serving bridge connection is currently known.
	sessionDir map[string]string
	// sessionAgent records the agent that reported each session (from bridge
	// events or agent-native hooks), so frames can fall back to that agent's
	// bridges when no serving bridge or directory route exists.
	sessionAgent        map[string]string
	servingBridgeStates map[string]*servingBridgeState
	observationSeq      uint64
	now                 func() time.Time

	// httpRoutes are extra HTTP handlers (e.g. the TUI-client /api routes)
	// registered via RegisterHandler before Run. Served on the same listener
	// as the bridge WebSocket endpoint.
	httpRoutes []httpRoute
}

type pendingRequest struct {
	ch   chan protocol.Envelope
	conn *conn
}

// httpRoute is one extra HTTP handler registered on the server's mux.
type httpRoute struct {
	pattern string
	handler http.HandlerFunc
}

// New constructs a Server from cfg. Call Run to bind and serve.
func New(cfg Config) *Server {
	if cfg.OwnerDisconnectDebounceSec == 0 {
		cfg.OwnerDisconnectDebounceSec = 10
	}
	if cfg.OwnerObservationStaleSec == 0 {
		cfg.OwnerObservationStaleSec = 300
	}
	return &Server{
		cfg: cfg,
		upgrader: websocket.Upgrader{
			CheckOrigin: func(*http.Request) bool { return true },
		},
		active:               make(map[string][]*conn),
		selectedProcess:      make(map[string]int),
		pending:              make(map[string]pendingRequest),
		sessionServingBridge: make(map[string]*conn),
		sessionDir:           make(map[string]string),
		sessionAgent:         make(map[string]string),
		servingBridgeStates:  make(map[string]*servingBridgeState),
		boundPrt:             cfg.Port,
		now:                  time.Now,
	}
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
	mux.HandleFunc(bridgePath, s.handleBridge)
	for _, route := range s.httpRoutes {
		mux.HandleFunc(route.pattern, route.handler)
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

// listen binds cfg.Port, or cfg.ListenAddr when set, or a dynamic loopback
// port when Port is zero.
func (s *Server) listen() (net.Listener, error) {
	if s.cfg.ListenAddr != "" {
		return net.Listen("tcp", s.cfg.ListenAddr)
	}
	if s.cfg.Port > 0 {
		return port.Listen(s.cfg.Port)
	}
	return port.AllocateListener()
}

// Addr returns the bound TCP port, or the configured port before Run.
func (s *Server) Addr() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.boundPrt
}

// IsConnected reports whether at least one bridge is currently registered.
func (s *Server) IsConnected() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return len(s.active) > 0
}

// Bridges returns the agent names of the currently connected bridges.
func (s *Server) Bridges() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]string, 0, len(s.active))
	for agent := range s.active {
		out = append(out, agent)
	}
	return out
}

// BridgeSummary holds the TUI-renderable info for one bridge connection.
type BridgeSummary struct {
	Agent         string                `json:"agent"`
	BridgeID      string                `json:"bridgeID"`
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

// ProcessSummary holds the TUI-renderable info for one agent process: the
// agent process PID (process.pid of the bridge, which runs in-process inside
// the agent) shared by one or more workspace bridges. Version is the bridge
// version reported by the process's bridges (first non-empty); different
// processes of the same agent may run different bridge versions.
type ProcessSummary struct {
	Agent        string                `json:"agent"`
	PID          int                   `json:"pid"`
	HostID       string                `json:"hostID"`
	GroupID      string                `json:"groupID"`
	GroupingMode protocol.GroupingMode `json:"groupingMode"`
	BridgeCount  int                   `json:"bridgeCount"`
	StartedAtMs  int64                 `json:"startedAtMs"`
	Version      string                `json:"version"`
	// Local reports whether the PID is a live process on this host. Bridges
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
// Signal 0 never delivers a signal: nil means the process exists, EPERM means
// it exists but belongs to another user, ESRCH means no such process.
func isLocalProcess(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

// ActiveProcesses returns the distinct agent processes (bridge PIDs) for the
// agent, sorted by PID descending (newest first). Each entry carries how many
// workspace bridges it hosts.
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

// processListLocked groups the connections of one agent by bridge PID (the
// agent process itself, since bridges run in-process). Caller holds s.mu
// (read).
func processListLocked(list []*conn, agent string) []ProcessSummary {
	byPID := make(map[string]ProcessSummary)
	for _, c := range list {
		if c.register == nil {
			continue
		}
		pp := int(c.register.BridgeProcessId)
		if pp <= 0 {
			// No bridge PID reported; fall back to the parent PID so the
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
		}
		ps.HostID = string(c.register.HostID)
		ps.GroupID = groupID
		ps.GroupingMode = mode
		ps.BridgeCount++
		ps.Local = mode == protocol.GroupingModeByProcess && isLocalProcess(pp)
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

// ActiveBridges returns every connected bridge across all agents, order by
// agent then pid descending (newest first).
func (s *Server) ActiveBridges() []BridgeSummary {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var out []BridgeSummary
	for agent, list := range s.active {
		for _, c := range list {
			if c.register == nil {
				continue
			}
			out = append(out, BridgeSummary{
				Agent:         agent,
				BridgeID:      summaryBridgeID(c.register),
				HostID:        string(c.register.HostID),
				GroupID:       connectionGroupID(c),
				GroupingMode:  groupingMode(c),
				PID:           int(c.register.BridgeProcessId),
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

// ActiveBridgesForAgent returns every connected bridge for one agent, including
// its exact host and grouping identity.
func (s *Server) ActiveBridgesForAgent(agent string) []BridgeSummary {
	bridges := s.ActiveBridges()
	out := make([]BridgeSummary, 0, len(bridges))
	for _, bridge := range bridges {
		if bridge.Agent == agent {
			out = append(out, bridge)
		}
	}
	return out
}

// SelectProcess sets the selected agent process for an agent. The caller
// provides the agent process PID (the bridge PID, since bridges run
// in-process) to select. Returns false when no bridge of that process is
// connected.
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
			if groupingMode(c) == protocol.GroupingModeByHost {
				s.selectedProcess[selectionKey(agent, location)] = 1
				s.clearServingBridgesInGroupLocked(agent, location, 1)
				return true
			}
			s.selectedProcess[selectionKey(agent, location)] = pid
			s.clearServingBridgesInGroupLocked(agent, location, pid)
			return true
		}
	}
	return false
}

func (s *Server) clearServingBridgesInGroupLocked(agent, location string, selectedPID int) {
	s.servingBridgeMu.Lock()
	defer s.servingBridgeMu.Unlock()
	for id, servingBridge := range s.sessionServingBridge {
		if servingBridge != nil && servingBridge.agent == agent && connectionGroupID(servingBridge) == normalizeLocation(location) && groupingMode(servingBridge) == protocol.GroupingModeByProcess && connectionProcessPID(servingBridge) != selectedPID {
			delete(s.sessionServingBridge, id)
		}
	}
}

func (s *Server) ClearProcessSelection(agent string) {
	s.ClearProcessSelectionInGroup(agent, "local")
}

func (s *Server) ClearProcessSelectionInGroup(agent, location string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.selectedProcess, selectionKey(agent, location))
}

// SelectedProcess returns the currently selected agent process for the agent:
// its process PID and the list of bridge connections that belong to it.
func (s *Server) SelectedProcess(agent string) (int, []BridgeSummary) {
	return s.SelectedProcessInGroup(agent, "local")
}

func (s *Server) SelectedProcessInGroup(agent, location string) (int, []BridgeSummary) {
	selPID := s.resolveSelectionLocked(agent, location)
	s.mu.RLock()
	defer s.mu.RUnlock()
	list := s.active[agent]
	var bridges []BridgeSummary
	for _, c := range list {
		if c.register == nil {
			continue
		}
		pp := int(c.register.BridgeProcessId)
		if pp <= 0 {
			pp = int(c.register.ParentProcessId)
		}
		if connectionGroupID(c) != normalizeLocation(location) || (groupingMode(c) == protocol.GroupingModeByProcess && pp != selPID) {
			continue
		}
		bridges = append(bridges, BridgeSummary{
			Agent:        agent,
			BridgeID:     summaryBridgeID(c.register),
			HostID:       string(c.register.HostID),
			GroupID:      connectionGroupID(c),
			GroupingMode: groupingMode(c),
			PID:          int(c.register.BridgeProcessId),
			ParentPID:    int(c.register.ParentProcessId),
			Project:      c.register.Project,
			Directory:    c.register.Directory,
			Version:      c.register.Version,
			StartedAtMs:  c.register.StartedAtUnixMs,
			Location:     c.location, LocationLabel: locationLabel(c.location),
		})
	}
	if len(bridges) > 0 && groupingModeForList(bridges) == protocol.GroupingModeByHost {
		return 0, bridges
	}
	return selPID, bridges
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
	for _, p := range processListLocked(list, agent) {
		if p.GroupID == location {
			if p.GroupingMode == protocol.GroupingModeByHost {
				s.selectedProcess[selectionKey(agent, location)] = 1
				return 1
			}
			s.selectedProcess[selectionKey(agent, location)] = p.PID
			return p.PID
		}
	}
	return 0
}

// hasProcessLocked reports whether any connection of the list belongs to the
// given agent process PID. Caller holds s.mu (read).
func hasProcessLocked(list []*conn, pid int) bool {
	for _, c := range list {
		if c.register == nil {
			continue
		}
		pp := int(c.register.BridgeProcessId)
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
	if list, ok := s.active["opencode"]; ok && len(list) > 0 {
		selPID := s.selectedProcess[selectionKey("opencode", "local")]
		return "opencode", "local", selPID
	}
	for agent, list := range s.active {
		if len(list) > 0 {
			groupID := connectionGroupID(list[0])
			selPID := s.selectedProcess[selectionKey(agent, groupID)]
			return agent, groupID, selPID
		}
	}
	return "", "", 0
}

// BridgeVersions returns the agent name and reported version of each
// connected bridge, for display in the TUI status bar.
func (s *Server) BridgeVersions() map[string]string {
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
// to the selected bridge. Use SendAll to broadcast.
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
// bridge (used for broadcast frames like remind/abort).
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

// sendEnvelope writes a pre-built envelope to every bridge of the selected
// OpenCode process (all workspace bridges sharing that parent PID). A query
// is answered by whichever bridge knows the session.
// sendEnvelope writes env to the bridges of the currently selected process.
func (s *Server) sendEnvelope(env protocol.Envelope) error {
	s.mu.RLock()
	agent, groupID, selPID := s.pickAgentAndProcess()
	if agent == "" || selPID <= 0 {
		s.mu.RUnlock()
		return ErrNoBridge
	}
	var conns []*conn
	for _, c := range s.active[agent] {
		if c.register == nil {
			continue
		}
		pp := int(c.register.BridgeProcessId)
		if pp <= 0 {
			pp = int(c.register.ParentProcessId)
		}
		if connectionGroupID(c) == groupID && (groupingMode(c) == protocol.GroupingModeByHost || pp == selPID) {
			conns = append(conns, c)
		}
	}
	s.mu.RUnlock()
	if len(conns) == 0 {
		return ErrNoBridge
	}
	var firstErr error
	for _, c := range conns {
		if err := c.send(env); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// sendEnvelopeTo writes env to the bridges of one named agent's selected
// process. An empty agent falls back to sendEnvelope's legacy selection.
func (s *Server) sendEnvelopeTo(agent string, env protocol.Envelope) error {
	if agent == "" {
		return s.sendEnvelope(env)
	}
	s.mu.RLock()
	list, ok := s.active[agent]
	selPID := s.selectedProcess[selectionKey(agent, "local")]
	if ok && (selPID <= 0 || !hasProcessLocked(list, selPID)) {
		selPID = 0
	}
	var conns []*conn
	if ok {
		for _, c := range list {
			if c.register == nil {
				continue
			}
			pp := int(c.register.BridgeProcessId)
			if pp <= 0 {
				pp = int(c.register.ParentProcessId)
			}
			if pp == selPID {
				conns = append(conns, c)
			}
		}
	}
	s.mu.RUnlock()
	if len(conns) == 0 {
		return ErrNoBridge
	}
	var firstErr error
	for _, c := range conns {
		if err := c.send(env); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// sendAllEnvelopes writes a pre-built envelope to every connected bridge.
func (s *Server) sendAllEnvelopes(env protocol.Envelope) error {
	s.mu.RLock()
	var conns []*conn
	for _, list := range s.active {
		conns = append(conns, list...)
	}
	s.mu.RUnlock()
	if len(conns) == 0 {
		return ErrNoBridge
	}
	var firstErr error
	for _, c := range conns {
		if err := c.send(env); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// SendToServingBridge marshals payload and writes it only to the bridge that last
// reported activity for the session. When no serving bridge is known (or it is gone)
// it falls back to the selected process's bridges. This keeps a reminder or
// abort from being injected once per workspace bridge in a multi-workspace
// process.
func (s *Server) SendToServingBridge(sessionID, frameType string, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("wsserver: encode %s payload: %w", frameType, err)
	}
	env := protocol.Envelope{Type: frameType, TS: protocol.Now(), Payload: raw}
	servingBridge := s.getServingBridge(sessionID)
	if servingBridge == nil || !s.isSelectedConn(servingBridge) {
		s.captureResult(nil, sessionID, frameType, debuglog.ResultNotFound, "no serving bridge for session")
		return ErrNoBridge
	}
	err = servingBridge.send(env)
	s.captureCommandOut(servingBridge, sessionID, frameType)
	return err
}

// SendToServingBridgeRequest delivers one correlated request to the session serving bridge and
// waits for its response. A failed stale serving bridge is replaced once using the
// remembered workspace or selected process.
func (s *Server) SendToServingBridgeRequest(ctx context.Context, sessionID, reqID, frameType string, payload any) (protocol.Envelope, error) {
	target := s.getServingBridge(sessionID)
	if target != nil && !s.isSelectedConn(target) {
		target = nil
	}
	if target == nil {
		return protocol.Envelope{}, ErrNoBridge
	}
	env, err := s.requestOnConn(ctx, target, reqID, frameType, payload)
	if err == nil {
		return env, nil
	}
	return protocol.Envelope{}, err
}

func (s *Server) fallbackTarget(sessionID string) *conn {
	s.servingBridgeMu.Lock()
	sessionDir := s.sessionDir[sessionID]
	sessionAgent := s.sessionAgent[sessionID]
	s.servingBridgeMu.Unlock()
	s.mu.RLock()
	agent, _, selPID := s.pickAgentAndProcess()
	if sessionAgent != "" {
		agent = sessionAgent
		selPID = s.selectedProcess[selectionKey(agent, "local")]
	}
	var target *conn
	if agent != "" && selPID > 0 {
		for _, c := range s.active[agent] {
			if c.register == nil || connectionProcessPID(c) != selPID || !s.isSelectedConn(c) {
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
	} else if agent != "" {
		// No selected process: any bridge of the reporting agent can serve
		// the request — prefer a session-scoped bridge over a host bridge.
		for _, c := range s.active[agent] {
			if c.register == nil {
				continue
			}
			if strings.Contains(c.register.Directory, agentMarker(agent)) {
				target = c
				break
			}
			if target == nil {
				target = c
			}
		}
	}
	s.mu.RUnlock()
	return target
}

func connectionProcessPID(c *conn) int {
	pp := int(c.register.BridgeProcessId)
	if pp <= 0 {
		pp = int(c.register.ParentProcessId)
	}
	return pp
}

func (s *Server) requestOnConn(ctx context.Context, c *conn, reqID, frameType string, payload any) (protocol.Envelope, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return protocol.Envelope{}, fmt.Errorf("wsserver: encode %s payload: %w", frameType, err)
	}
	ch := make(chan protocol.Envelope, 1)
	s.mu.Lock()
	s.pending[reqID] = pendingRequest{ch: ch, conn: c}
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.pending, reqID)
		s.mu.Unlock()
	}()
	if err := c.send(protocol.Envelope{Type: frameType, ID: reqID, TS: protocol.Now(), Payload: raw}); err != nil {
		s.captureResult(c, payloadSessionID(raw), frameType, debuglog.ResultFailure, err.Error())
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
		s.captureResult(c, payloadSessionID(raw), frameType, debuglog.ResultTimeout, ctx.Err().Error())
		return protocol.Envelope{}, ctx.Err()
	}
}

// SendToSession marshals payload and writes it only to the bridge that serves
// the session, or failing that the bridge whose workspace directory matches
// the session's. Unlike SendToServingBridge it does NOT fall back to the selected
// process: a session that no connected bridge knows about is reported as
// ErrNoBridge. This is the right contract for the session-test endpoints,
// where a bogus sessionID must surface as "not found" rather than being
// delivered to an unrelated process. The directory fallback scans every
// agent's bridges: a session's directory identifies its serving agent, so
// matching on it must not be limited to one agent's process set.
func (s *Server) SendToSession(sessionID, frameType string, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("wsserver: encode %s payload: %w", frameType, err)
	}
	env := protocol.Envelope{Type: frameType, TS: protocol.Now(), Payload: raw}
	if servingBridge := s.getServingBridge(sessionID); servingBridge != nil && s.isSelectedConn(servingBridge) {
		if err := servingBridge.send(env); err == nil {
			s.emitServingBridge(sessionID, activitylog.ActionServingBridgeCommandRouted, activitylog.ResultSuccess, frameType, servingBridge)
			s.captureCommandOut(servingBridge, sessionID, frameType)
			return nil
		}
	}
	s.emitServingBridge(sessionID, activitylog.ActionServingBridgeRouteFailed, activitylog.ResultFailure, frameType, nil)
	s.captureResult(nil, sessionID, frameType, debuglog.ResultNotFound, "no serving bridge for session")
	return ErrNoBridge
}

func (s *Server) emitServingBridge(sessionID, action, result, detail string, c *conn) {
	if s.cfg.OnServingBridgeActivity == nil {
		return
	}
	s.cfg.OnServingBridgeActivity(ServingBridgeActivity{SessionID: sessionID, Action: action, Result: result, Detail: detail, ServingBridge: servingBridgeSnapshot(c, action)})
}

func servingBridgeSnapshot(c *conn, transition string) activitylog.ServingBridgeSnapshot {
	if c == nil || c.register == nil {
		return activitylog.ServingBridgeSnapshot{LastTransition: transition}
	}
	return activitylog.ServingBridgeSnapshot{Agent: c.agent, HostID: string(c.register.HostID), BridgeID: string(c.register.BridgeID), PID: c.register.BridgeProcessId, Location: normalizeLocation(c.location), ConnectionState: "connected", LastTransition: transition}
}

func observedSessionID(event observedEvent) string {
	switch event.kind {
	case protocol.FrameEventActive:
		return event.active.SessionID
	case protocol.FrameEventPause:
		return event.pause.SessionID
	case protocol.FrameEventAbort:
		return event.abort.SessionID
	case protocol.FrameEventIdle:
		return event.idle.SessionID
	case protocol.FrameEventDeleted:
		return event.deleted.SessionID
	case protocol.FrameEventCommand:
		return event.command.SessionID
	case protocol.FrameToolBoss:
		return event.boss.SessionID
	case protocol.FrameToolBossPause:
		return event.bossPause.SessionID
	default:
		return ""
	}
}

// getServingBridge returns the bridge connection that serves a session, or nil when no
// serving bridge has been recorded yet. Caller may be any goroutine.
func (s *Server) getServingBridge(sessionID string) *conn {
	if sessionID == "" {
		return nil
	}
	s.servingBridgeMu.Lock()
	servingBridge := s.sessionServingBridge[sessionID]
	s.servingBridgeMu.Unlock()
	return servingBridge
}

func (s *Server) isServingBridgeEvent(c *conn, sessionID string) bool {
	return c != nil && c == s.getServingBridge(sessionID)
}

// setServingBridge records the bridge connection that last reported activity for a
// session. Caller may be any goroutine.
func (s *Server) setServingBridge(sessionID string, c *conn) {
	if sessionID == "" || c == nil {
		return
	}
	s.servingBridgeMu.Lock()
	s.sessionServingBridge[sessionID] = c
	s.servingBridgeMu.Unlock()
}

func (s *Server) rebindServingBridge(c *conn) {
	if c == nil || c.register == nil {
		return
	}
	s.servingBridgeMu.Lock()
	defer s.servingBridgeMu.Unlock()
	for id, state := range s.servingBridgeStates {
		if state.servingBridge == nil || state.disconnectedAt.IsZero() || !sameStableBridge(state.servingBridge, c) {
			continue
		}
		previous := state.servingBridge
		state.servingBridge = c
		state.disconnectedAt = time.Time{}
		s.sessionServingBridge[id] = c
		if event, ok := state.latestByBridge[previous]; ok {
			event.conn = c
			state.latestByBridge[c] = event
			delete(state.latestByBridge, previous)
		}
	}
}

func sameStableBridge(a, b *conn) bool {
	if a == nil || b == nil || a.register == nil || b.register == nil || a.agent != b.agent {
		return false
	}
	if a.register.BridgeID != "" || b.register.BridgeID != "" {
		return a.register.BridgeID != "" && a.register.BridgeID == b.register.BridgeID
	}
	return a.register.BridgeInstanceID != "" && a.register.BridgeInstanceID == b.register.BridgeInstanceID
}

func (s *Server) observe(sessionID string, c *conn, event observedEvent) bool {
	if sessionID == "" || c == nil {
		return false
	}
	now := s.now()
	s.servingBridgeMu.Lock()
	state := s.servingBridgeStates[sessionID]
	if state == nil {
		state = &servingBridgeState{latestByBridge: make(map[*conn]observedEvent)}
		s.servingBridgeStates[sessionID] = state
	}
	s.observationSeq++
	event.conn = c
	event.sequence = s.observationSeq
	event.observedAt = now
	state.latestByBridge[c] = event
	if state.servingBridge == nil {
		state.servingBridge = c
		state.servingBridgeObservedAt = now
		state.disconnectedAt = time.Time{}
		s.emitServingBridge(sessionID, activitylog.ActionServingBridgeClaimed, activitylog.ResultSuccess, "first observation", c)
	} else if state.servingBridge == c {
		state.servingBridgeObservedAt = now
		state.disconnectedAt = time.Time{}
	}
	isServingBridge := state.servingBridge == c
	if isServingBridge {
		s.sessionServingBridge[sessionID] = c
	}
	s.servingBridgeMu.Unlock()
	return isServingBridge
}

// setDir records the workspace directory a session belongs to (from the latest
// event frame). Kept separately from the serving bridge connection so reminders can be
// routed precisely even after the serving bridge disconnects.
func (s *Server) setDir(sessionID, directory string) {
	if sessionID == "" || directory == "" {
		return
	}
	s.servingBridgeMu.Lock()
	s.sessionDir[sessionID] = directory
	s.servingBridgeMu.Unlock()
}

// SetSessionDir records the workspace directory a session belongs to so
// SendToSession/SendToServingBridge can route frames to the bridge whose registered
// directory matches — used for sessions created by agent-native hooks that
// never touch a WebSocket connection.
func (s *Server) SetSessionDir(sessionID, directory string) {
	s.setDir(sessionID, directory)
}

// SetSessionAgent records which agent reported a session, so frames fall back
// to that agent's bridges when no serving bridge or directory route exists.
func (s *Server) SetSessionAgent(sessionID, agent string) {
	if sessionID == "" || agent == "" {
		return
	}
	s.servingBridgeMu.Lock()
	s.sessionAgent[sessionID] = agent
	s.servingBridgeMu.Unlock()
}

// BindSessionSource records an HTTP hook session serving bridge only when the claimed
// identity exactly matches a currently registered bridge. Hook fields are
// transport input, not authority: unmatched and incomplete claims leave the
// serving bridge unset so callers may use their legacy metadata fallback.
func (s *Server) BindSessionSource(sessionID, agent string, source protocol.HookSource) bool {
	if sessionID == "" || agent == "" || !source.IsComplete() {
		return false
	}
	if protocol.DeriveBridgeID(protocol.BridgeIdentity{
		HostID: source.HostID, BridgePID: source.BridgePID, BridgeStartedAtMs: source.BridgeStartedAtMs,
	}) != source.RegisteredBridgeID() {
		return false
	}
	s.mu.RLock()
	var servingBridge *conn
	for _, candidate := range s.active[agent] {
		if candidate.register == nil || candidate.register.HostID != source.HostID || candidate.register.BridgeID != source.RegisteredBridgeID() || candidate.register.BridgePID != source.BridgePID || candidate.register.BridgeStartedAtMs != source.BridgeStartedAtMs {
			continue
		}
		if source.AgentProcessPID != nil && (candidate.register.AgentProcessPID == nil || *candidate.register.AgentProcessPID != *source.AgentProcessPID) {
			continue
		}
		servingBridge = candidate
		break
	}
	s.mu.RUnlock()
	if servingBridge == nil {
		return false
	}
	s.bindServingBridge(sessionID, servingBridge)
	return true
}

func (s *Server) bindServingBridge(sessionID string, c *conn) {
	s.servingBridgeMu.Lock()
	state := s.servingBridgeStates[sessionID]
	if state == nil {
		state = &servingBridgeState{latestByBridge: make(map[*conn]observedEvent)}
		s.servingBridgeStates[sessionID] = state
	}
	state.servingBridge = c
	state.servingBridgeObservedAt = s.now()
	state.disconnectedAt = time.Time{}
	s.sessionServingBridge[sessionID] = c
	s.servingBridgeMu.Unlock()
}

// clearServingBridge drops every session-serving bridge entry pointing at c (called when the
// connection is torn down, so reminders fall back to the process bridges).
func (s *Server) clearServingBridge(c *conn) {
	s.servingBridgeMu.Lock()
	now := s.now()
	for id, state := range s.servingBridgeStates {
		if state.servingBridge == c {
			state.disconnectedAt = now
			s.sessionServingBridge[id] = c
			s.emitServingBridge(id, activitylog.ActionServingBridgeDisconnect, activitylog.ResultSuccess, "bridge disconnected", c)
			s.emitServingBridge(id, activitylog.ActionServingBridgeGraceStarted, activitylog.ResultSuccess, "disconnect grace started", c)
		}
	}
	s.servingBridgeMu.Unlock()
	s.failPending(c, errorEnvelope("disconnect", "bridge disconnected"))
}

func (s *Server) reapServingBridges(now time.Time) {
	debounce := time.Duration(s.cfg.OwnerDisconnectDebounceSec) * time.Second
	stale := time.Duration(s.cfg.OwnerObservationStaleSec) * time.Second
	type servingBridgeReap struct {
		id                      string
		state                   *servingBridgeState
		servingBridge           *conn
		servingBridgeObservedAt time.Time
		disconnectedAt          time.Time
		candidates              []observedEvent
	}
	var reaps []servingBridgeReap
	s.servingBridgeMu.Lock()
	for id, state := range s.servingBridgeStates {
		if (!state.disconnectedAt.IsZero() && now.Sub(state.disconnectedAt) >= debounce) ||
			(state.servingBridge != nil && state.disconnectedAt.IsZero() && now.Sub(state.servingBridgeObservedAt) >= stale) {
			candidates := make([]observedEvent, 0, len(state.latestByBridge))
			for _, candidate := range state.latestByBridge {
				candidates = append(candidates, candidate)
			}
			reaps = append(reaps, servingBridgeReap{id: id, state: state, servingBridge: state.servingBridge, servingBridgeObservedAt: state.servingBridgeObservedAt, disconnectedAt: state.disconnectedAt, candidates: candidates})
		}
	}
	s.servingBridgeMu.Unlock()

	var takeovers []observedEvent
	for _, reap := range reaps {
		candidate := s.latestConnectedCandidate(reap.candidates, reap.servingBridge)
		if candidate.conn == nil {
			continue
		}
		s.servingBridgeMu.Lock()
		state := s.servingBridgeStates[reap.id]
		if state == reap.state && state.servingBridge == reap.servingBridge && state.servingBridgeObservedAt == reap.servingBridgeObservedAt && state.disconnectedAt == reap.disconnectedAt {
			state.servingBridge = candidate.conn
			state.servingBridgeObservedAt = candidate.observedAt
			state.disconnectedAt = time.Time{}
			s.sessionServingBridge[reap.id] = candidate.conn
			takeovers = append(takeovers, candidate)
		}
		s.servingBridgeMu.Unlock()
	}
	for _, event := range takeovers {
		s.emitServingBridge(observedSessionID(event), activitylog.ActionServingBridgeEventReplayed, activitylog.ResultSuccess, "candidate event replayed", event.conn)
		s.applyObservedEvent(event)
	}
}

func (s *Server) latestConnectedCandidate(candidates []observedEvent, servingBridge *conn) observedEvent {
	var best observedEvent
	for _, candidate := range candidates {
		if candidate.conn == servingBridge || !sameBridgeGroup(servingBridge, candidate.conn) || candidate.sequence <= best.sequence || !s.isConnected(candidate.conn) {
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
	case protocol.FrameEventActive:
		if s.cfg.OnActive != nil {
			s.cfg.OnActive(event.active, event.conn.agent)
		}
	case protocol.FrameEventPause:
		if s.cfg.OnPause != nil {
			s.cfg.OnPause(event.pause)
		}
	case protocol.FrameEventAbort:
		if s.cfg.OnAbort != nil {
			s.cfg.OnAbort(event.abort)
		}
	case protocol.FrameEventIdle:
		if s.cfg.OnIdle != nil {
			s.cfg.OnIdle(event.idle)
		}
	case protocol.FrameEventDeleted:
		if s.cfg.OnDeleted != nil {
			s.cfg.OnDeleted(event.deleted)
		}
	case protocol.FrameEventCommand:
		if s.cfg.OnCommand != nil {
			s.cfg.OnCommand(event.command)
		}
	case protocol.FrameToolBoss:
		if s.cfg.OnBoss != nil {
			s.cfg.OnBoss(event.boss)
		}
	case protocol.FrameToolBossPause:
		if s.cfg.OnBossPause != nil {
			s.cfg.OnBossPause(event.bossPause)
		}
	}
}

func sameBridgeGroup(a, b *conn) bool {
	if a == nil || b == nil || a.register == nil || b.register == nil || a.agent != b.agent {
		return false
	}
	mode := protocol.GroupingModeForAgent(a.agent)
	if mode == protocol.GroupingModeByHost {
		return a.register.HostID == b.register.HostID
	}
	return connectionProcessPID(a) == connectionProcessPID(b)
}

// handleBridge upgrades an accepted /bridge request and serves its read loop.
func (s *Server) handleBridge(w http.ResponseWriter, r *http.Request) {
	ws, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return // Upgrade already wrote the HTTP error response.
	}
	c := &conn{ws: ws, name: r.RemoteAddr, location: locationFromRemoteAddr(r.RemoteAddr), lastHeartbeat: time.Now()}

	s.readLoop(c)
}

// readLoop consumes frames until the connection fails or is closed.
func (s *Server) readLoop(c *conn) {
	defer func() {
		_ = c.close()
		s.clearServingBridge(c)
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
		var env protocol.Envelope
		if err := json.Unmarshal(data, &env); err != nil {
			_ = c.send(errorEnvelope("bad_frame", err.Error()))
			continue
		}
		c.touch()
		s.dispatch(c, env)
	}
}

// dispatch routes a decoded frame to its handler.
func (s *Server) dispatch(c *conn, env protocol.Envelope) {
	s.captureInbound(c, env)
	switch env.Type {
	case protocol.FrameHeartbeat:
		// Lease already refreshed by touch().
	case protocol.FrameRegister:
		s.handleRegister(c, env)
	case protocol.FrameUnregister:
		var p protocol.UnregisterPayload
		if decode(env, &p) == nil && s.cfg.OnUnregister != nil {
			s.cfg.OnUnregister(p)
		}
		_ = c.close()
	case protocol.FrameEventActive:
		if !s.isSelectedConn(c) {
			return
		}
		var p protocol.ActivePayload
		if decode(env, &p) == nil {
			if s.observe(p.SessionID, c, observedEvent{kind: protocol.FrameEventActive, active: p}) {
				s.setDir(p.SessionID, p.Directory)
				if s.cfg.OnActive != nil {
					s.cfg.OnActive(p, c.agent)
				}
			}
		}
	case protocol.FrameEventPause:
		if !s.isSelectedConn(c) {
			return
		}
		var p protocol.PausePayload
		if decode(env, &p) == nil {
			if s.observe(p.SessionID, c, observedEvent{kind: protocol.FrameEventPause, pause: p}) {
				s.setDir(p.SessionID, p.Directory)
				if s.cfg.OnPause != nil {
					s.cfg.OnPause(p)
				}
			}
		}
	case protocol.FrameEventAbort:
		if !s.isSelectedConn(c) {
			return
		}
		var p protocol.AbortEventPayload
		if decode(env, &p) == nil {
			if s.observe(p.SessionID, c, observedEvent{kind: protocol.FrameEventAbort, abort: p}) {
				s.setDir(p.SessionID, p.Directory)
				if s.cfg.OnAbort != nil {
					s.cfg.OnAbort(p)
				}
			}
		}
	case protocol.FrameEventIdle:
		if !s.isSelectedConn(c) {
			return
		}
		var p protocol.IdleEventPayload
		if decode(env, &p) == nil {
			if s.observe(p.SessionID, c, observedEvent{kind: protocol.FrameEventIdle, idle: p}) {
				s.setDir(p.SessionID, p.Directory)
				if s.cfg.OnIdle != nil {
					s.cfg.OnIdle(p)
				}
			}
		}
	case protocol.FrameEventDeleted:
		if !s.isSelectedConn(c) {
			return
		}
		var p protocol.DeletedEventPayload
		if decode(env, &p) == nil {
			if s.observe(p.SessionID, c, observedEvent{kind: protocol.FrameEventDeleted, deleted: p}) {
				s.setDir(p.SessionID, p.Directory)
				if s.cfg.OnDeleted != nil {
					s.cfg.OnDeleted(p)
				}
			}
		}
	case protocol.FrameEventSessionInfo:
		var p protocol.SessionInfoPayload
		if decode(env, &p) == nil && s.isServingBridgeEvent(c, p.SessionID) && s.cfg.OnSessionInfo != nil {
			s.cfg.OnSessionInfo(p)
		}
	case protocol.FrameEventCommand:
		if !s.isSelectedConn(c) {
			return
		}
		var p protocol.CommandPayload
		if decode(env, &p) == nil {
			if s.observe(p.SessionID, c, observedEvent{kind: protocol.FrameEventCommand, command: p}) {
				s.setDir(p.SessionID, p.Directory)
				if s.cfg.OnCommand != nil {
					s.cfg.OnCommand(p)
				}
			}
		}
	case protocol.FrameToolBoss:
		if !s.isSelectedConn(c) {
			return
		}
		var p protocol.BossToolPayload
		if decode(env, &p) == nil {
			if s.observe(p.SessionID, c, observedEvent{kind: protocol.FrameToolBoss, boss: p}) {
				if s.cfg.OnBoss != nil {
					s.cfg.OnBoss(p)
				}
			}
		}
	case protocol.FrameToolBossPause:
		if !s.isSelectedConn(c) {
			return
		}
		var p protocol.BossPauseToolPayload
		if decode(env, &p) == nil {
			if s.observe(p.SessionID, c, observedEvent{kind: protocol.FrameToolBossPause, bossPause: p}) {
				s.setDir(p.SessionID, p.Directory)
				if s.cfg.OnBossPause != nil {
					s.cfg.OnBossPause(p)
				}
				_ = c.send(protocol.Envelope{
					Type:    protocol.FrameBossPauseAck,
					ID:      env.ID,
					TS:      protocol.Now(),
					Payload: mustMarshal(protocol.BossPauseAckPayload{SessionID: p.SessionID, RequestID: env.ID}),
				})
			}
		}
	case protocol.FrameError:
		var p protocol.ErrorPayload
		if decode(env, &p) == nil {
			s.captureResult(c, p.Context, env.Type, debuglog.ResultFailure, fmt.Sprintf("%s: %s", p.Code, p.Message))
			if s.cfg.OnError != nil {
				s.cfg.OnError(p)
			}
		}
		s.resolve(c, env)
	case protocol.FrameRemindAck:
		var p protocol.RemindAckPayload
		if decode(env, &p) == nil {
			s.captureResult(c, p.SessionID, protocol.FrameRemind, debuglog.ResultSuccess, fmt.Sprintf("bridge %s ack (requestID=%s)", p.BridgeInstanceID, p.RequestID))
			if s.cfg.OnRemindReceipt != nil {
				s.cfg.OnRemindReceipt(p.SessionID, p.RequestID, p.BridgeInstanceID)
			}
		}
		s.resolve(c, env)
	case protocol.FrameAbortAck:
		var p protocol.AbortAckPayload
		if decode(env, &p) == nil {
			s.captureResult(c, p.SessionID, protocol.FrameAbort, debuglog.ResultSuccess, fmt.Sprintf("bridge %s ack (requestID=%s)", p.BridgeInstanceID, p.RequestID))
			if s.cfg.OnAbortReceipt != nil {
				s.cfg.OnAbortReceipt(p.SessionID, p.RequestID, p.BridgeInstanceID)
			}
		}
		s.resolve(c, env)
	case protocol.FrameDebugInfo:
		// Diagnostic-only frame (Debug.md §4): consumed for debug capture in
		// captureInbound above; there is no business handling for it.
	case protocol.FrameOCSession, protocol.FrameOCStatus,
		protocol.FrameOCAborted, protocol.FrameOCPrompted,
		protocol.FrameBossPauseAck:
		s.resolve(c, env)
	default:
		_ = c.send(errorEnvelope("unknown_frame", env.Type))
	}
}

func (s *Server) isSelectedConn(c *conn) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if c == nil || c.register == nil {
		return false
	}
	selected := s.selectedProcess[selectionKey(c.agent, connectionGroupID(c))]
	if selected <= 0 {
		return false
	}
	return groupingMode(c) == protocol.GroupingModeByHost || connectionProcessPID(c) == selected
}

func selectionKey(agent, location string) string { return agent + "\x00" + normalizeLocation(location) }

func groupingMode(c *conn) protocol.GroupingMode {
	if c != nil && c.register != nil && c.register.GroupingMode != "" {
		return c.register.GroupingMode
	}
	return protocol.GroupingModeForAgent(c.agent)
}

func connectionGroupID(c *conn) string {
	if c == nil || c.register == nil || c.register.HostID == "" {
		return normalizeLocation(c.location)
	}
	return string(c.register.HostID)
}

func groupingModeForList(bridges []BridgeSummary) protocol.GroupingMode {
	if len(bridges) == 0 {
		return protocol.GroupingModeByProcess
	}
	return bridges[0].GroupingMode
}

func summaryBridgeID(register *protocol.RegisterPayload) string {
	if register.BridgeID != "" {
		return string(register.BridgeID)
	}
	return register.BridgeInstanceID
}

func normalizeRegistrationGrouping(p protocol.RegisterPayload) protocol.RegisterPayload {
	p.GroupingMode = protocol.GroupingModeForAgent(p.Agent)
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

// handleRegister validates a register frame, replies with welcome, and notifies.
func (s *Server) handleRegister(c *conn, env protocol.Envelope) {
	var p protocol.RegisterPayload
	if err := decode(env, &p); err != nil {
		_ = c.send(errorEnvelope("bad_register", err.Error()))
		return
	}
	// Auth gate: an old plugin that never learned the shared token registers
	// without payload.token and is refused here — it is never added to the
	// active set, never welcomed, and never triggers OnRegister.
	if s.cfg.AuthToken != "" && p.Token != s.cfg.AuthToken {
		_ = c.send(errorEnvelope("auth.rejected", "invalid or missing auth token"))
		_ = c.close()
		return
	}
	// Identity/version gate: Central holds the compatibility policy alone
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
	if p.BridgeID == "" && p.HostID != "" && p.BridgePID > 0 && p.BridgeStartedAtMs > 0 {
		p.BridgeID = protocol.DeriveBridgeID(protocol.BridgeIdentity{
			HostID: p.HostID, BridgePID: p.BridgePID, BridgeStartedAtMs: p.BridgeStartedAtMs,
		})
	}
	if p.BridgeInstanceID == "" {
		p.BridgeInstanceID = string(p.BridgeID)
	}
	if p.BridgeInstanceID == "" {
		p.BridgeInstanceID = p.Agent + ":" + p.Directory
	}

	s.mu.Lock()
	c.name = bridgeName(p)
	c.agent = p.Agent
	c.register = &p
	s.active[p.Agent] = append(s.active[p.Agent], c)
	s.mu.Unlock()
	s.rebindServingBridge(c)

	if err := c.send(protocol.Envelope{
		Type:    protocol.FrameWelcome,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.WelcomePayload{Token: uuid.NewString()}),
	}); err != nil {
		return
	}
	if s.cfg.OnRegister != nil {
		s.cfg.OnRegister(p)
	}
}

// bridgeName builds the display label shown on the TUI bridges page.
func bridgeName(p protocol.RegisterPayload) string {
	if p.Project != "" {
		return fmt.Sprintf("%s (%s)", p.Project, p.BridgeInstanceID)
	}
	return p.BridgeInstanceID
}

// RequestSessionGet asks a specific agent's bridge for a single session by ID.
// The agent routes the request to the right bridge; when empty it falls back
// to the legacy single-bridge selection.
func (s *Server) RequestSessionGet(ctx context.Context, agent, id string) (*protocol.OCSession, error) {
	reqID := uuid.NewString()
	env, err := s.requestTo(ctx, agent, reqID, protocol.FrameOCSessionGet, protocol.OCRequestGetSession{
		RequestID: reqID,
		SessionID: id,
	})
	if err != nil {
		return nil, err
	}
	var p protocol.OCSessionPayload
	if err := decode(env, &p); err != nil {
		return nil, err
	}
	return p.Session, nil
}

// request sends a correlated frame and waits for the matching response.
func (s *Server) request(ctx context.Context, reqID, frameType string, payload any) (protocol.Envelope, error) {
	return s.requestTo(ctx, "", reqID, frameType, payload)
}

// requestTo sends a correlated frame to one agent's bridge (empty agent uses
// the legacy single-bridge selection) and waits for the matching response.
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
		s.captureResult(nil, payloadSessionID(raw), frameType, debuglog.ResultTimeout, ctx.Err().Error())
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
	// pending.conn is nil for requests broadcast to a process's bridges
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
			s.reapServingBridges(now)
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
		delete(s.selectedProcess, selectionKey(c.agent, connectionGroupID(c)))
		return
	}
	key := selectionKey(c.agent, connectionGroupID(c))
	selPID := s.selectedProcess[key]
	if selPID > 0 && !hasProcessInGroupLocked(s.active[c.agent], connectionGroupID(c), selPID) {
		delete(s.selectedProcess, key)
	}
}

// dropConn closes a single registered connection and removes it from the map.
func (s *Server) dropConn(c *conn, reason string) {
	s.mu.Lock()
	if c.agent != "" {
		s.removeConnLocked(c)
	}
	s.mu.Unlock()
	s.clearServingBridge(c)
	_ = c.send(errorEnvelope("disconnect", reason))
	_ = c.close()
	if s.cfg.OnDisconnect != nil {
		s.cfg.OnDisconnect()
	}
}

// dropAll closes and clears every registered bridge, notifying the app.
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
// endpoints (install, restart, etc.). Non-browser clients (curl, bridge)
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
// non-browser request (curl, Node bridge) — always allowed.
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

// agentMarker returns a substring that distinguishes a session-scoped bridge
// directory from a host/MCP-parent bridge directory for an agent. WorkBuddy
// spawns one bridge per session under its own workspace dir; the host bridge
// lives under a temp CLI-host dir and cannot reliably reach the control plane.
func agentMarker(agent string) string {
	switch agent {
	case "workbuddy":
		return "WorkBuddy"
	default:
		return ""
	}
}
