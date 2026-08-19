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

// mustRegisterBridge dials a fresh bridge connection to s and completes the
// register handshake so the conn is tracked with agent/register populated.
func mustRegisterBridge(t *testing.T, s *Server, reg protocol.RegisterPayload) *websocket.Conn {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.handleBridge(w, r)
	}))
	t.Cleanup(srv.Close)
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+bridgePath, nil)
	if err != nil {
		t.Fatalf("dial %s: %v", reg.Directory, err)
	}
	t.Cleanup(func() { _ = ws.Close() })
	if err := ws.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameRegister,
		TS:      protocol.Now(),
		Payload: mustMarshal(reg),
	}); err != nil {
		t.Fatalf("register %s: %v", reg.Directory, err)
	}
	var env protocol.Envelope
	if err := ws.ReadJSON(&env); err != nil {
		t.Fatalf("read welcome for %s: %v", reg.Directory, err)
	}
	if env.Type != protocol.FrameWelcome {
		t.Fatalf("register %s: got %q, want welcome", reg.Directory, env.Type)
	}
	return ws
}

// readFrame reads one frame with a deadline, or fails the test.
func readFrame(t *testing.T, ws *websocket.Conn, who string) protocol.Envelope {
	t.Helper()
	_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
	var env protocol.Envelope
	if err := ws.ReadJSON(&env); err != nil {
		t.Fatalf("read %s: %v", who, err)
	}
	return env
}

// expectSilence asserts no frame arrives within the window.
func expectSilence(t *testing.T, ws *websocket.Conn, who string) {
	t.Helper()
	_ = ws.SetReadDeadline(time.Now().Add(150 * time.Millisecond))
	var env protocol.Envelope
	if err := ws.ReadJSON(&env); err == nil {
		t.Fatalf("%s received unexpected frame %q", who, env.Type)
	}
}

func TestSendDeliversOnlyToSelectedProcess(t *testing.T) {
	s := New(Config{})
	b1 := mustRegisterBridge(t, s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/a", BridgeInstanceID: "b1"})
	b2 := mustRegisterBridge(t, s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/b", BridgeInstanceID: "b2"})
	// Newest process (highest bridge PID) becomes the selection on register.
	b3 := mustRegisterBridge(t, s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 300, ParentProcessId: 9001, Directory: "/c", BridgeInstanceID: "b3"})

	pid, _ := s.SelectedProcess("opencode")
	if pid != 300 {
		t.Fatalf("selected process = %d, want 300", pid)
	}

	if err := s.Send(protocol.FrameRemind, protocol.RemindPayload{SessionID: "ses", Text: "hi"}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	// Only the selected process's bridge sees the frame.
	if got := readFrame(t, b3, "b3 (selected process)"); got.Type != protocol.FrameRemind {
		t.Fatalf("b3 frame type = %q, want remind", got.Type)
	}
	expectSilence(t, b1, "b1 (other process)")
	expectSilence(t, b2, "b2 (other process)")
}

func TestSendAllReachesEveryBridge(t *testing.T) {
	s := New(Config{})
	b1 := mustRegisterBridge(t, s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 100, ParentProcessId: 9000, Directory: "/a", BridgeInstanceID: "b1"})
	b2 := mustRegisterBridge(t, s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 200, ParentProcessId: 9001, Directory: "/b", BridgeInstanceID: "b2"})

	if err := s.SendAll(protocol.FrameRemind, protocol.RemindPayload{SessionID: "ses", Text: "hi"}); err != nil {
		t.Fatalf("SendAll: %v", err)
	}
	for _, ws := range []*websocket.Conn{b1, b2} {
		if got := readFrame(t, ws, "broadcast target"); got.Type != protocol.FrameRemind {
			t.Fatalf("frame type = %q, want remind", got.Type)
		}
	}
}

func TestRemindPayloadRoundTrips(t *testing.T) {
	raw, err := json.Marshal(protocol.RemindPayload{SessionID: "s-1", Text: "第 1/10 次提醒"})
	if err != nil {
		t.Fatal(err)
	}
	var p protocol.RemindPayload
	if err := json.Unmarshal(raw, &p); err != nil {
		t.Fatal(err)
	}
	if p.SessionID != "s-1" || p.Text != "第 1/10 次提醒" {
		t.Fatalf("payload mismatch: %+v", p)
	}
}
