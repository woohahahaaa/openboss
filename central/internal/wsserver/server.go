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
	"sync"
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

// Config carries the listen port and the event callbacks the app installs.
// Every callback is optional; nil callbacks are skipped.
type Config struct {
	// Port is the TCP port to listen on; 0 allocates a free loopback port.
	Port int
	// OnRegister fires after a bridge completes registration.
	OnRegister func(protocol.RegisterPayload)
	// OnUnregister fires when a bridge explicitly unregisters.
	OnUnregister func(protocol.UnregisterPayload)
	// OnActive fires for every observed session activity event.
	OnActive func(protocol.ActivePayload)
	// OnPause fires when a session reports itself paused.
	OnPause func(protocol.PausePayload)
	// OnCommand fires for user-typed slash-command invocations.
	OnCommand func(protocol.CommandPayload)
	// OnWogo fires when the wogo custom tool sets a quiet threshold.
	OnWogo func(protocol.WogoToolPayload)
	// OnWogoPause fires when the wogo_pause custom tool is invoked.
	OnWogoPause func(protocol.WogoPauseToolPayload)
	// OnError fires for error frames reported by the bridge.
	OnError func(protocol.ErrorPayload)
	// OnDuplicate fires when a second bridge of the same agent registers.
	OnDuplicate func(previous protocol.RegisterPayload)
	// OnDisconnect fires when a bridge connection is torn down.
	OnDisconnect func()
}

// conn is a single live bridge connection.
type conn struct {
	ws   *websocket.Conn
	name string

	register *protocol.RegisterPayload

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
	active   *conn
	dupCount int
	pending  map[string]chan protocol.Envelope
	boundPrt int
}

// New constructs a Server from cfg. Call Run to bind and serve.
func New(cfg Config) *Server {
	return &Server{
		cfg: cfg,
		upgrader: websocket.Upgrader{
			CheckOrigin: func(*http.Request) bool { return true },
		},
		pending:  make(map[string]chan protocol.Envelope),
		boundPrt: cfg.Port,
	}
}

// Run binds the listener and serves until ctx is cancelled.
func (s *Server) Run(ctx context.Context) error {
	ln, err := s.listen()
	if err != nil {
		return err
	}

	s.mu.Lock()
	s.boundPrt = ln.Addr().(*net.TCPAddr).Port
	s.mu.Unlock()

	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != bridgePath {
			http.NotFound(w, r)
			return
		}
		s.handleBridge(w, r)
	})

	srv := &http.Server{
		Handler:           mux,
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
		s.dropActive("server stopping")
		return ctx.Err()
	case err := <-errCh:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return fmt.Errorf("wsserver: serve: %w", err)
	}
}

// listen binds cfg.Port, or a dynamic loopback port when it is zero.
func (s *Server) listen() (net.Listener, error) {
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

// IsConnected reports whether a bridge is currently registered.
func (s *Server) IsConnected() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.active != nil
}

// Bridges returns the names of the currently connected bridges. The slice has
// more than one element only in the duplicate-bridge error case.
func (s *Server) Bridges() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var out []string
	if s.active != nil {
		out = append(out, s.active.name)
	}
	for i := 0; i < s.dupCount; i++ {
		out = append(out, fmt.Sprintf("<duplicate-%d>", i+1))
	}
	return out
}

// Send marshals payload into an envelope of the given frame type and writes it
// to the connected bridge.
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

// sendEnvelope writes a pre-built envelope to the active bridge.
func (s *Server) sendEnvelope(env protocol.Envelope) error {
	s.mu.RLock()
	c := s.active
	s.mu.RUnlock()
	if c == nil {
		return ErrNoBridge
	}
	return c.send(env)
}

// handleBridge upgrades an accepted /bridge request and serves its read loop.
func (s *Server) handleBridge(w http.ResponseWriter, r *http.Request) {
	ws, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return // Upgrade already wrote the HTTP error response.
	}
	c := &conn{ws: ws, name: r.RemoteAddr, lastHeartbeat: time.Now()}

	s.mu.Lock()
	previous := s.active
	if previous != nil {
		s.dupCount++
		s.mu.Unlock()
		agentName := "an agent"
		var prevCopy protocol.RegisterPayload
		if previous.register != nil {
			agentName = previous.register.Agent
			if agentName == "" {
				agentName = "an agent"
			}
			prevCopy = *previous.register
		}
		_ = c.send(errorEnvelope("duplicate_bridge",
			fmt.Sprintf("a second %s bridge is already connected; close the other %s instance and retry",
				agentName, agentName)))
		if s.cfg.OnDuplicate != nil {
			s.cfg.OnDuplicate(prevCopy)
		}
		_ = c.close()
		s.dropActive("duplicate bridge")
		return
	}
	s.active = c
	s.mu.Unlock()

	s.readLoop(c)
}

// readLoop consumes frames until the connection fails or is closed.
func (s *Server) readLoop(c *conn) {
	defer func() {
		_ = c.close()
		s.mu.Lock()
		if s.active == c {
			s.active = nil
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
		var p protocol.ActivePayload
		if decode(env, &p) == nil && s.cfg.OnActive != nil {
			s.cfg.OnActive(p)
		}
	case protocol.FrameEventPause:
		var p protocol.PausePayload
		if decode(env, &p) == nil && s.cfg.OnPause != nil {
			s.cfg.OnPause(p)
		}
	case protocol.FrameEventCommand:
		var p protocol.CommandPayload
		if decode(env, &p) == nil && s.cfg.OnCommand != nil {
			s.cfg.OnCommand(p)
		}
	case protocol.FrameToolWogo:
		var p protocol.WogoToolPayload
		if decode(env, &p) == nil && s.cfg.OnWogo != nil {
			s.cfg.OnWogo(p)
		}
	case protocol.FrameToolWogoP:
		var p protocol.WogoPauseToolPayload
		if decode(env, &p) == nil && s.cfg.OnWogoPause != nil {
			s.cfg.OnWogoPause(p)
		}
	case protocol.FrameError:
		var p protocol.ErrorPayload
		if decode(env, &p) == nil && s.cfg.OnError != nil {
			s.cfg.OnError(p)
		}
	case protocol.FrameOCSession, protocol.FrameOCStatus,
		protocol.FrameOCAborted, protocol.FrameOCPrompted:
		s.resolve(env)
	default:
		_ = c.send(errorEnvelope("unknown_frame", env.Type))
	}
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

	s.mu.Lock()
	if s.active == c {
		c.name = bridgeName(p)
		c.register = &p
	}
	s.mu.Unlock()

	if err := s.Send(protocol.FrameWelcome, protocol.WelcomePayload{Token: uuid.NewString()}); err != nil {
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

// RequestSessionGet asks the bridge for a single session by ID.
func (s *Server) RequestSessionGet(ctx context.Context, id string) (*protocol.OCSession, error) {
	reqID := uuid.NewString()
	env, err := s.request(ctx, reqID, protocol.FrameOCSessionGet, protocol.OCRequestGetSession{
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

// RequestSessionList asks the bridge for every session it knows about.
func (s *Server) RequestSessionList(ctx context.Context) ([]protocol.OCSession, error) {
	reqID := uuid.NewString()
	env, err := s.request(ctx, reqID, protocol.FrameOCSessionLst, protocol.OCRequestSessionList{
		RequestID: reqID,
	})
	if err != nil {
		return nil, err
	}
	var p protocol.OCSessionPayload
	if err := decode(env, &p); err != nil {
		return nil, err
	}
	return p.Sessions, nil
}

// RequestStatus asks the bridge for the busy/idle map of all sessions.
func (s *Server) RequestStatus(ctx context.Context) (*protocol.OCStatus, error) {
	reqID := uuid.NewString()
	env, err := s.request(ctx, reqID, protocol.FrameOCStatusGet, protocol.OCRequestStatusGet{
		RequestID: reqID,
	})
	if err != nil {
		return nil, err
	}
	var p protocol.OCStatusPayload
	if err := decode(env, &p); err != nil {
		return nil, err
	}
	return p.Status, nil
}

// request sends a correlated frame and waits for the matching response.
func (s *Server) request(ctx context.Context, reqID, frameType string, payload any) (protocol.Envelope, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return protocol.Envelope{}, fmt.Errorf("wsserver: encode %s payload: %w", frameType, err)
	}

	ch := make(chan protocol.Envelope, 1)
	s.mu.Lock()
	s.pending[reqID] = ch
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.pending, reqID)
		s.mu.Unlock()
	}()

	if err := s.sendEnvelope(protocol.Envelope{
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
func (s *Server) resolve(env protocol.Envelope) {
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
	ch, ok := s.pending[reqID]
	s.mu.RUnlock()
	if !ok {
		return
	}
	select {
	case ch <- env:
	default:
	}
}

// reapExpired terminates a connection that has missed its heartbeat lease.
func (s *Server) reapExpired(ctx context.Context) {
	t := time.NewTicker(leaseTick)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-t.C:
			s.mu.RLock()
			c := s.active
			s.mu.RUnlock()
			if c != nil && c.expired(now) {
				s.dropActive("heartbeat lease expired")
			}
		}
	}
}

// dropActive closes and clears the active connection, notifying the app.
func (s *Server) dropActive(reason string) {
	s.mu.Lock()
	c := s.active
	s.active = nil
	s.mu.Unlock()
	if c == nil {
		return
	}
	_ = c.send(errorEnvelope("disconnect", reason))
	_ = c.close()
	if s.cfg.OnDisconnect != nil {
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
