// Package wsserver implements the WOGO Central WebSocket endpoint that Bridge
// connects to. Exactly one bridge connection is served at a time: when a second
// bridge registers, the duplicate is recorded so the app can surface the
// design-mandated error page.
//
// The server also owns request/response correlation for the Central → Bridge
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
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"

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
	// OnWogo fires when the wogo custom tool sets a quiet threshold.
	OnWogo func(protocol.WogoToolPayload)
	// OnWogoPause fires when the wogo_pause custom tool is invoked.
	OnWogoPause func(protocol.WogoPauseToolPayload)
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
	OnDisconnect func()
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

	// ownerMu guards sessionOwner: sessionID -> the bridge connection that
	// last reported activity for that session. Reminders/aborts are routed to
	// that single bridge so a multi-workspace process does not inject one
	// reminder N times (every workspace bridge shares the same session store).
	ownerMu      sync.Mutex
	sessionOwner map[string]*conn
	// sessionDir records the workspace directory each session belongs to (from
	// the latest event frame), so a reminder can be routed to the exact bridge
	// that owns the session even when no owner connection is currently known.
	sessionDir map[string]string
	// sessionAgent records the agent that reported each session (from bridge
	// events or agent-native hooks), so frames can fall back to that agent's
	// bridges when no owner or directory route exists.
	sessionAgent map[string]string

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
	return &Server{
		cfg: cfg,
		upgrader: websocket.Upgrader{
			CheckOrigin: func(*http.Request) bool { return true },
		},
		active:          make(map[string][]*conn),
		selectedProcess: make(map[string]int),
		pending:         make(map[string]pendingRequest),
		sessionOwner:    make(map[string]*conn),
		sessionDir:      make(map[string]string),
		sessionAgent:    make(map[string]string),
		boundPrt:        cfg.Port,
	}
}

// RegisterHandler adds an HTTP handler (e.g. a TUI-client API route) to the
// server's mux. Must be called before Run.
func (s *Server) RegisterHandler(pattern string, h http.HandlerFunc) {
	s.httpRoutes = append(s.httpRoutes, httpRoute{pattern: pattern, handler: h})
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

	mux := http.NewServeMux()
	mux.HandleFunc(bridgePath, s.handleBridge)
	for _, route := range s.httpRoutes {
		mux.HandleFunc(route.pattern, route.handler)
	}

	srv := &http.Server{
		Handler:           withCORS(mux),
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
	Agent         string
	BridgeID      string
	PID           int
	ParentPID     int
	Project       string
	Directory     string
	Version       string
	StartedAtMs   int64
	Location      string
	LocationLabel string
}

// ProcessSummary holds the TUI-renderable info for one agent process: the
// agent process PID (process.pid of the bridge, which runs in-process inside
// the agent) shared by one or more workspace bridges. Version is the bridge
// version reported by the process's bridges (first non-empty); different
// processes of the same agent may run different bridge versions.
type ProcessSummary struct {
	Agent       string `json:"agent"`
	PID         int    `json:"pid"`
	BridgeCount int    `json:"bridgeCount"`
	StartedAtMs int64  `json:"startedAtMs"`
	Version     string `json:"version"`
	// Local reports whether the PID is a live process on this host. Bridges
	// connecting from another machine (ListenAddr beyond loopback) report a
	// PID that does not exist locally.
	Local         bool   `json:"local"`
	Location      string `json:"location"`
	LocationLabel string `json:"locationLabel"`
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
		key := fmt.Sprintf("%d\x00%s", pp, location)
		ps := byPID[key]
		ps.Agent = agent
		ps.PID = pp
		ps.BridgeCount++
		ps.Local = isLocalProcess(pp)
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
				BridgeID:      c.register.BridgeInstanceID,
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
		if c.register != nil && normalizeLocation(c.location) == normalizeLocation(location) && connectionProcessPID(c) == pid {
			s.selectedProcess[selectionKey(agent, location)] = pid
			s.clearOwnersInGroupLocked(agent, location, pid)
			return true
		}
	}
	return false
}

func (s *Server) clearOwnersInGroupLocked(agent, location string, selectedPID int) {
	s.ownerMu.Lock()
	defer s.ownerMu.Unlock()
	for id, owner := range s.sessionOwner {
		if owner != nil && owner.agent == agent && normalizeLocation(owner.location) == normalizeLocation(location) && connectionProcessPID(owner) != selectedPID {
			delete(s.sessionOwner, id)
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
	if selPID <= 0 {
		return 0, nil
	}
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
		if pp != selPID || c.location != location {
			continue
		}
		bridges = append(bridges, BridgeSummary{
			Agent:       agent,
			BridgeID:    c.register.BridgeInstanceID,
			PID:         int(c.register.BridgeProcessId),
			ParentPID:   int(c.register.ParentProcessId),
			Project:     c.register.Project,
			Directory:   c.register.Directory,
			Version:     c.register.Version,
			StartedAtMs: c.register.StartedAtUnixMs,
			Location:    c.location, LocationLabel: locationLabel(c.location),
		})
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
		if p.Location == location {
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
		if c.register != nil && normalizeLocation(c.location) == normalizeLocation(location) && connectionProcessPID(c) == pid {
			return true
		}
	}
	return false
}

// pickAgentAndProcess returns the agent and selected process PID. Caller
// holds s.mu.RLock.
func (s *Server) pickAgentAndProcess() (string, int) {
	if list, ok := s.active["opencode"]; ok && len(list) > 0 {
		selPID := s.selectedProcess[selectionKey("opencode", "local")]
		return "opencode", selPID
	}
	for agent, list := range s.active {
		if len(list) > 0 {
			selPID := s.selectedProcess[selectionKey(agent, "local")]
			return agent, selPID
		}
	}
	return "", 0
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
	agent, selPID := s.pickAgentAndProcess()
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
		if pp == selPID {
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

// SendToOwner marshals payload and writes it only to the bridge that last
// reported activity for the session. When no owner is known (or it is gone)
// it falls back to the selected process's bridges. This keeps a reminder or
// abort from being injected once per workspace bridge in a multi-workspace
// process.
func (s *Server) SendToOwner(sessionID, frameType string, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("wsserver: encode %s payload: %w", frameType, err)
	}
	env := protocol.Envelope{Type: frameType, TS: protocol.Now(), Payload: raw}
	owner := s.getOwner(sessionID)
	if owner != nil && !s.isSelectedConn(owner) {
		owner = nil
	}
	if owner != nil {
		if err := owner.send(env); err == nil {
			return nil
		}
	}
	// No known owner (e.g. after a restart with no new activity): deliver to
	// the exact bridge whose workspace directory matches the session's, or
	// failing that one bridge of the selected process — never to all of them,
	// since every workspace bridge shares the session store and broadcasting
	// would inject the reminder once per workspace.
	s.ownerMu.Lock()
	sessionDir := s.sessionDir[sessionID]
	sessionAgent := s.sessionAgent[sessionID]
	s.ownerMu.Unlock()
	s.mu.RLock()
	agent, selPID := s.pickAgentAndProcess()
	if sessionAgent != "" {
		// Prefer the agent that actually reported the session (hook-created
		// sessions never go through a bridge), falling back to its selected
		// process if one is recorded.
		agent = sessionAgent
		selPID = s.selectedProcess[selectionKey(agent, "local")]
	}
	var target *conn
	if agent != "" && selPID > 0 {
		for _, c := range s.active[agent] {
			if c.register == nil {
				continue
			}
			pp := int(c.register.BridgeProcessId)
			if pp <= 0 {
				pp = int(c.register.ParentProcessId)
			}
			if pp != selPID {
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
		// No selected process (or no selection recorded): any bridge of the
		// agent can forward the frame — prompts are addressed by session ID.
		// Prefer a session-scoped bridge (registered under the agent's own
		// workspace dir) over a host/MCP-parent bridge, whose control-plane
		// port discovery may be wrong.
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
	if target != nil {
		return target.send(env)
	}
	return ErrNoBridge
}

// SendToOwnerRequest delivers one correlated request to the session owner and
// waits for its response. A failed stale owner is replaced once using the
// remembered workspace or selected process.
func (s *Server) SendToOwnerRequest(ctx context.Context, sessionID, reqID, frameType string, payload any) (protocol.Envelope, error) {
	target := s.getOwner(sessionID)
	if target != nil && !s.isSelectedConn(target) {
		target = nil
	}
	if target == nil {
		target = s.fallbackTarget(sessionID)
	}
	if target == nil {
		return protocol.Envelope{}, ErrNoBridge
	}
	env, err := s.requestOnConn(ctx, target, reqID, frameType, payload)
	if err == nil {
		return env, nil
	}
	if errors.Is(err, errRequestSend) && target == s.getOwner(sessionID) {
		s.clearOwner(target)
		fallback := s.fallbackTarget(sessionID)
		if fallback != nil && fallback != target {
			return s.requestOnConn(ctx, fallback, reqID, frameType, payload)
		}
	}
	return protocol.Envelope{}, err
}

func (s *Server) fallbackTarget(sessionID string) *conn {
	s.ownerMu.Lock()
	sessionDir := s.sessionDir[sessionID]
	sessionAgent := s.sessionAgent[sessionID]
	s.ownerMu.Unlock()
	s.mu.RLock()
	agent, selPID := s.pickAgentAndProcess()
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
		return protocol.Envelope{}, ctx.Err()
	}
}

// SendToSession marshals payload and writes it only to the bridge that owns
// the session, or failing that the bridge whose workspace directory matches
// the session's. Unlike SendToOwner it does NOT fall back to the selected
// process: a session that no connected bridge knows about is reported as
// ErrNoBridge. This is the right contract for the session-test endpoints,
// where a bogus sessionID must surface as "not found" rather than being
// delivered to an unrelated process. The directory fallback scans every
// agent's bridges: a session's directory identifies its owning agent, so
// matching on it must not be limited to one agent's process set.
func (s *Server) SendToSession(sessionID, frameType string, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("wsserver: encode %s payload: %w", frameType, err)
	}
	env := protocol.Envelope{Type: frameType, TS: protocol.Now(), Payload: raw}
	if owner := s.getOwner(sessionID); owner != nil && s.isSelectedConn(owner) {
		if err := owner.send(env); err == nil {
			return nil
		}
	}
	s.ownerMu.Lock()
	sessionDir := s.sessionDir[sessionID]
	sessionAgent := s.sessionAgent[sessionID]
	s.ownerMu.Unlock()
	s.mu.RLock()
	var target *conn
	if sessionDir != "" {
		for _, list := range s.active {
			for _, c := range list {
				if c.register != nil && c.register.Directory == sessionDir {
					target = c
					break
				}
			}
			if target != nil {
				break
			}
		}
	}
	if target == nil && sessionAgent != "" {
		// Hook-created sessions have no directory route after a restart;
		// any bridge of the reporting agent can forward the frame. Prefer a
		// session-scoped bridge over the host bridge for the same reason as
		// above.
		for _, c := range s.active[sessionAgent] {
			if c.register == nil {
				continue
			}
			if strings.Contains(c.register.Directory, agentMarker(sessionAgent)) {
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
		return target.send(env)
	}
	return ErrNoBridge
}

// getOwner returns the bridge connection that owns a session, or nil when no
// owner has been recorded yet. Caller may be any goroutine.
func (s *Server) getOwner(sessionID string) *conn {
	if sessionID == "" {
		return nil
	}
	s.ownerMu.Lock()
	owner := s.sessionOwner[sessionID]
	s.ownerMu.Unlock()
	return owner
}

// setOwner records the bridge connection that last reported activity for a
// session. Caller may be any goroutine.
func (s *Server) setOwner(sessionID string, c *conn) {
	if sessionID == "" || c == nil {
		return
	}
	s.ownerMu.Lock()
	s.sessionOwner[sessionID] = c
	s.ownerMu.Unlock()
}

// setDir records the workspace directory a session belongs to (from the latest
// event frame). Kept separately from the owner connection so reminders can be
// routed precisely even after the owner disconnects.
func (s *Server) setDir(sessionID, directory string) {
	if sessionID == "" || directory == "" {
		return
	}
	s.ownerMu.Lock()
	s.sessionDir[sessionID] = directory
	s.ownerMu.Unlock()
}

// SetSessionDir records the workspace directory a session belongs to so
// SendToSession/SendToOwner can route frames to the bridge whose registered
// directory matches — used for sessions created by agent-native hooks that
// never touch a WebSocket connection.
func (s *Server) SetSessionDir(sessionID, directory string) {
	s.setDir(sessionID, directory)
}

// SetSessionAgent records which agent reported a session, so frames fall back
// to that agent's bridges when no owner or directory route exists.
func (s *Server) SetSessionAgent(sessionID, agent string) {
	if sessionID == "" || agent == "" {
		return
	}
	s.ownerMu.Lock()
	s.sessionAgent[sessionID] = agent
	s.ownerMu.Unlock()
}

// clearOwner drops every session-owner entry pointing at c (called when the
// connection is torn down, so reminders fall back to the process bridges).
func (s *Server) clearOwner(c *conn) {
	s.ownerMu.Lock()
	for id, owner := range s.sessionOwner {
		if owner == c {
			delete(s.sessionOwner, id)
		}
	}
	s.ownerMu.Unlock()
	s.failPending(c, errorEnvelope("disconnect", "bridge disconnected"))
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
		s.clearOwner(c)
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
			// First reporter becomes the owner; later bridges cannot steal it.
			if s.getOwner(p.SessionID) == nil {
				s.setOwner(p.SessionID, c)
			}
			s.setDir(p.SessionID, p.Directory)
			if s.cfg.OnActive != nil {
				s.cfg.OnActive(p, c.agent)
			}
		}
	case protocol.FrameEventPause:
		if !s.isSelectedConn(c) {
			return
		}
		var p protocol.PausePayload
		if decode(env, &p) == nil {
			// A pause is a global fact about the session: any workspace bridge
			// of the shared OpenCode process may report it, regardless of which
			// bridge first reported activity (the owner). The owner mechanism
			// only guards the reminder-send direction, so a non-owner pause is
			// accepted here rather than dropped.
			s.setOwner(p.SessionID, c)
			s.setDir(p.SessionID, p.Directory)
			if s.cfg.OnPause != nil {
				s.cfg.OnPause(p)
			}
		}
	case protocol.FrameEventAbort:
		if !s.isSelectedConn(c) {
			return
		}
		var p protocol.AbortEventPayload
		if decode(env, &p) == nil {
			s.setOwner(p.SessionID, c)
			s.setDir(p.SessionID, p.Directory)
			if s.cfg.OnAbort != nil {
				s.cfg.OnAbort(p)
			}
		}
	case protocol.FrameEventIdle:
		if !s.isSelectedConn(c) {
			return
		}
		var p protocol.IdleEventPayload
		if decode(env, &p) == nil {
			s.setOwner(p.SessionID, c)
			s.setDir(p.SessionID, p.Directory)
			if s.cfg.OnIdle != nil {
				s.cfg.OnIdle(p)
			}
		}
	case protocol.FrameEventDeleted:
		if !s.isSelectedConn(c) {
			return
		}
		var p protocol.DeletedEventPayload
		if decode(env, &p) == nil {
			s.setOwner(p.SessionID, c)
			s.setDir(p.SessionID, p.Directory)
			if s.cfg.OnDeleted != nil {
				s.cfg.OnDeleted(p)
			}
		}
	case protocol.FrameEventSessionInfo:
		var p protocol.SessionInfoPayload
		if decode(env, &p) == nil && s.cfg.OnSessionInfo != nil {
			s.cfg.OnSessionInfo(p)
		}
	case protocol.FrameEventCommand:
		if !s.isSelectedConn(c) {
			return
		}
		var p protocol.CommandPayload
		if decode(env, &p) == nil {
			s.setOwner(p.SessionID, c)
			s.setDir(p.SessionID, p.Directory)
			if s.cfg.OnCommand != nil {
				s.cfg.OnCommand(p)
			}
		}
	case protocol.FrameToolWogo:
		if !s.isSelectedConn(c) {
			return
		}
		var p protocol.WogoToolPayload
		if decode(env, &p) == nil {
			s.setOwner(p.SessionID, c)
			if s.cfg.OnWogo != nil {
				s.cfg.OnWogo(p)
			}
		}
	case protocol.FrameToolWogoP:
		if !s.isSelectedConn(c) {
			return
		}
		var p protocol.WogoPauseToolPayload
		if decode(env, &p) == nil {
			s.setOwner(p.SessionID, c)
			s.setDir(p.SessionID, p.Directory)
			if s.cfg.OnWogoPause != nil {
				s.cfg.OnWogoPause(p)
			}
			_ = c.send(protocol.Envelope{
				Type:    protocol.FrameWogoPauseAck,
				ID:      env.ID,
				TS:      protocol.Now(),
				Payload: mustMarshal(protocol.WogoPauseAckPayload{SessionID: p.SessionID, RequestID: env.ID}),
			})
		}
	case protocol.FrameError:
		var p protocol.ErrorPayload
		if decode(env, &p) == nil && s.cfg.OnError != nil {
			s.cfg.OnError(p)
		}
		s.resolve(c, env)
	case protocol.FrameRemindAck:
		var p protocol.RemindAckPayload
		if decode(env, &p) == nil && s.cfg.OnRemindReceipt != nil {
			s.cfg.OnRemindReceipt(p.SessionID, p.RequestID, p.BridgeInstanceID)
		}
		s.resolve(c, env)
	case protocol.FrameAbortAck:
		var p protocol.AbortAckPayload
		if decode(env, &p) == nil && s.cfg.OnAbortReceipt != nil {
			s.cfg.OnAbortReceipt(p.SessionID, p.RequestID, p.BridgeInstanceID)
		}
		s.resolve(c, env)
	case protocol.FrameOCSession, protocol.FrameOCStatus,
		protocol.FrameOCAborted, protocol.FrameOCPrompted,
		protocol.FrameWogoPauseAck:
		s.resolve(c, env)
	default:
		_ = c.send(errorEnvelope("unknown_frame", env.Type))
	}
}

func (s *Server) isSelectedConn(c *conn) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return c != nil && c.register != nil && s.selectedProcess[selectionKey(c.agent, c.location)] > 0 && connectionProcessPID(c) == s.selectedProcess[selectionKey(c.agent, c.location)]
}

func selectionKey(agent, location string) string { return agent + "\x00" + normalizeLocation(location) }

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
	if p.BridgeInstanceID == "" {
		_ = c.send(errorEnvelope("bad_register", "bridgeInstanceID is required"))
		return
	}
	if p.Agent == "" {
		_ = c.send(errorEnvelope("bad_register", "agent is required"))
		return
	}

	s.mu.Lock()
	c.name = bridgeName(p)
	c.agent = p.Agent
	c.register = &p
	s.active[p.Agent] = append(s.active[p.Agent], c)
	s.mu.Unlock()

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
		delete(s.selectedProcess, selectionKey(c.agent, c.location))
		return
	}
	key := selectionKey(c.agent, c.location)
	selPID := s.selectedProcess[key]
	if selPID > 0 && !hasProcessInGroupLocked(s.active[c.agent], c.location, selPID) {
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
	s.clearOwner(c)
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
