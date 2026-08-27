package wsserver

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

// dialBridge opens a raw bridge connection to s without completing the
// register handshake, so the test can send an arbitrary register frame.
func dialBridge(t *testing.T, s *Server) *websocket.Conn {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.handleBridge(w, r)
	}))
	t.Cleanup(srv.Close)
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+bridgePath, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { _ = ws.Close() })
	return ws
}

// sendRegister writes one register frame and returns the first frame Central
// replies with.
func sendRegister(t *testing.T, ws *websocket.Conn, reg protocol.RegisterPayload) protocol.Envelope {
	t.Helper()
	if err := ws.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameRegister,
		TS:      protocol.Now(),
		Payload: mustMarshal(reg),
	}); err != nil {
		t.Fatalf("write register: %v", err)
	}
	return readFrame(t, ws, "register reply")
}

// TestRegisterAuth_rejectsLegacyPluginWithoutToken pins the core version-gate:
// an old plugin whose register payload carries no token field is refused with
// an auth.rejected error frame and its connection is closed — it never becomes
// active and never fires OnRegister.
func TestRegisterAuth_rejectsLegacyPluginWithoutToken(t *testing.T) {
	// Given: a server with auth enabled and a legacy-style register payload
	// (no Token field at all).
	registered := 0
	s := New(Config{AuthToken: "s3cret", OnRegister: func(protocol.RegisterPayload) { registered++ }})
	ws := dialBridge(t, s)
	reg := protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/a", BridgeInstanceID: "b1"}

	// When: the old plugin registers.
	env := sendRegister(t, ws, reg)

	// Then: it gets an auth.rejected error frame and the socket is closed.
	if env.Type != protocol.FrameError {
		t.Fatalf("frame type = %q, want error", env.Type)
	}
	var p protocol.ErrorPayload
	if err := json.Unmarshal(env.Payload, &p); err != nil {
		t.Fatal(err)
	}
	if p.Code != "auth.rejected" {
		t.Fatalf("error code = %q, want auth.rejected", p.Code)
	}
	_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := ws.ReadMessage(); err == nil {
		t.Fatal("expected connection to be closed after auth rejection")
	}
	// No welcome was ever sent, OnRegister never fired, nothing is active.
	if registered != 0 {
		t.Fatalf("OnRegister fired %d times, want 0", registered)
	}
	if s.IsConnected() || len(s.Bridges()) != 0 {
		t.Fatalf("server tracks the rejected connection: connected=%v bridges=%v", s.IsConnected(), s.Bridges())
	}
}

// TestRegisterAuth_rejectsWrongToken pins that a plugin carrying an incorrect
// token is refused exactly like a token-less one.
func TestRegisterAuth_rejectsWrongToken(t *testing.T) {
	// Given: auth enabled, register carrying a wrong token.
	s := New(Config{AuthToken: "s3cret"})
	ws := dialBridge(t, s)
	reg := protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, Directory: "/a", BridgeInstanceID: "b1", Token: "wrong-token"}

	// When: the plugin registers.
	env := sendRegister(t, ws, reg)

	// Then: auth.rejected and the connection is closed.
	if env.Type != protocol.FrameError {
		t.Fatalf("frame type = %q, want error", env.Type)
	}
	var p protocol.ErrorPayload
	if err := json.Unmarshal(env.Payload, &p); err != nil || p.Code != "auth.rejected" {
		t.Fatalf("error = %+v, want auth.rejected", p)
	}
	_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := ws.ReadMessage(); err == nil {
		t.Fatal("expected connection to be closed after auth rejection")
	}
}

// TestRegisterAuth_acceptsMatchingToken pins that a new-style plugin carrying
// the correct token registers normally: welcome frame, OnRegister fired, and
// the bridge becomes active.
func TestRegisterAuth_acceptsMatchingToken(t *testing.T) {
	// Given: auth enabled.
	registered := 0
	var gotAgent string
	s := New(Config{AuthToken: "s3cret", OnRegister: func(p protocol.RegisterPayload) {
		registered++
		gotAgent = p.Agent
	}})
	ws := dialBridge(t, s)
	reg := protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, Directory: "/a", BridgeInstanceID: "b1", Token: "s3cret"}

	// When: the plugin registers with the correct token.
	env := sendRegister(t, ws, reg)

	// Then: it is welcomed and becomes the active bridge.
	if env.Type != protocol.FrameWelcome {
		t.Fatalf("frame type = %q, want welcome", env.Type)
	}
	if registered != 1 || gotAgent != "opencode" {
		t.Fatalf("OnRegister fired %d times for %q, want once for opencode", registered, gotAgent)
	}
	if !s.IsConnected() || len(s.Bridges()) != 1 || s.Bridges()[0] != "opencode" {
		t.Fatalf("bridge not active: connected=%v bridges=%v", s.IsConnected(), s.Bridges())
	}
}

// TestRegisterAuth_disabledWhenAuthTokenEmpty pins the backward-compatibility
// contract: with no AuthToken configured the register flow is byte-for-byte
// identical to before (a token-less register succeeds).
func TestRegisterAuth_disabledWhenAuthTokenEmpty(t *testing.T) {
	// Given: a server without auth configured.
	registered := 0
	s := New(Config{OnRegister: func(protocol.RegisterPayload) { registered++ }})
	ws := dialBridge(t, s)
	reg := protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, Directory: "/a", BridgeInstanceID: "b1"}

	// When: a token-less plugin registers.
	env := sendRegister(t, ws, reg)

	// Then: registration succeeds exactly as before.
	if env.Type != protocol.FrameWelcome {
		t.Fatalf("frame type = %q, want welcome", env.Type)
	}
	if registered != 1 {
		t.Fatalf("OnRegister fired %d times, want 1", registered)
	}
}
