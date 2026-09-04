package wsserver

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// mustRegisterEye dials a fresh eye connection to s and completes the
// register handshake so the conn is tracked with agent/register populated.
func mustRegisterEye(t *testing.T, s *Server, reg protocol.RegisterPayload) *websocket.Conn {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.handleEye(w, r)
	}))
	t.Cleanup(srv.Close)
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+eyePath, nil)
	if err != nil {
		t.Fatalf("dial %s: %v", reg.Directory, err)
	}
	t.Cleanup(func() { _ = ws.Close() })
	if err := ws.WriteJSON(eventEnvelope(reg.Agent, string(reg.HostID), protocol.EventRegister, reg)); err != nil {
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

// readEvent reads one unified envelope (Center → Eye `ack` receipts use this
// shape) with a deadline, or fails the test.
func readEvent(t *testing.T, ws *websocket.Conn, who string) protocol.EventEnvelope {
	t.Helper()
	_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
	var env protocol.EventEnvelope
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
	b1 := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", GroupingMode: protocol.GroupingModeByProcess, EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1"})
	b2 := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", GroupingMode: protocol.GroupingModeByProcess, EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "b2"})
	b3 := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", GroupingMode: protocol.GroupingModeByProcess, EyeProcessId: 300, ParentProcessId: 9001, Directory: "/c", EyeInstanceID: "b3"})

	if !selectTestEye(s, "opencode", 300) {
		t.Fatal("SelectProcess(300) failed")
	}

	if err := s.Send(protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "ses", Type: "reminder", Content: "hi"}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	// Only the selected process's eye sees the frame.
	if got := readFrame(t, b3, "b3 (selected process)"); got.Type != protocol.FrameSendMessage {
		t.Fatalf("b3 frame type = %q, want remind", got.Type)
	}
	expectSilence(t, b1, "b1 (other process)")
	expectSilence(t, b2, "b2 (other process)")
}

func TestSameDirectoryEyesRemainConnected(t *testing.T) {
	// Given
	s := New(Config{})
	_ = mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", GroupingMode: protocol.GroupingModeByProcess, EyeProcessId: 100, Directory: "/same", EyeInstanceID: "b1"})
	_ = mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", GroupingMode: protocol.GroupingModeByProcess, EyeProcessId: 200, Directory: "/same", EyeInstanceID: "b2"})

	// When
	processes := s.ActiveProcesses("opencode")

	// Then
	if len(processes) != 2 {
		t.Fatalf("processes = %d, want two connected eye processes", len(processes))
	}
}

func TestLocalAndLANSelectionsAreIsolated(t *testing.T) {
	s := New(Config{})
	local := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: "local-host", EyeProcessId: 100, EyeInstanceID: "local"})
	lan := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: "lan-host", EyeProcessId: 200, EyeInstanceID: "lan"})
	s.mu.Lock()
	for _, c := range s.active["opencode"] {
		if c.register.EyeInstanceID == "lan" {
			c.location = "lan:10.0.0.2"
		}
	}
	s.mu.Unlock()
	if !s.SelectProcessInGroup("opencode", "local-host", 100) || !s.SelectProcessInGroup("opencode", "lan-host", 200) {
		t.Fatal("group selection failed")
	}
	if err := s.Send(protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "local", Type: "reminder"}); err != nil {
		t.Fatal(err)
	}
	if got := readFrame(t, local, "local"); got.Type != protocol.FrameSendMessage {
		t.Fatalf("local frame = %q", got.Type)
	}
	expectSilence(t, lan, "lan")
}

func TestSendAllReachesEveryEye(t *testing.T) {
	s := New(Config{})
	b1 := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1"})
	b2 := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 200, ParentProcessId: 9001, Directory: "/b", EyeInstanceID: "b2"})

	if err := s.SendAll(protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "ses", Type: "reminder", Content: "hi"}); err != nil {
		t.Fatalf("SendAll: %v", err)
	}
	for _, ws := range []*websocket.Conn{b1, b2} {
		if got := readFrame(t, ws, "broadcast target"); got.Type != protocol.FrameSendMessage {
			t.Fatalf("frame type = %q, want remind", got.Type)
		}
	}
}

func TestSendDeliversToEveryEyeInSelectedByHostRuntime(t *testing.T) {
	// Given
	s := New(Config{})
	first := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-a", EyeID: "a-1", EyeProcessId: 100, GroupingMode: protocol.GroupingModeByHost})
	second := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-a", EyeID: "a-2", EyeProcessId: 200, GroupingMode: protocol.GroupingModeByHost})

	// When
	if !s.SelectProcessInGroup("chatgpt", "host-a", 0) {
		t.Fatal("by-host selection failed")
	}
	err := s.Send(protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "ses", Type: "reminder"})

	// Then
	if err != nil {
		t.Fatalf("Send: %v", err)
	}
	if got := readFrame(t, first, "first host eye"); got.Type != protocol.FrameSendMessage {
		t.Fatalf("first frame = %q, want remind", got.Type)
	}
	if got := readFrame(t, second, "second host eye"); got.Type != protocol.FrameSendMessage {
		t.Fatalf("second frame = %q, want remind", got.Type)
	}
}

func TestRemindPayloadRoundTrips(t *testing.T) {
	raw, err := json.Marshal(protocol.SendMessagePayload{SessionID: "s-1", Content: "第 1/10 次提醒", Type: "reminder"})
	if err != nil {
		t.Fatal(err)
	}
	var p protocol.SendMessagePayload
	if err := json.Unmarshal(raw, &p); err != nil {
		t.Fatal(err)
	}
	if p.SessionID != "s-1" || p.Content != "第 1/10 次提醒" {
		t.Fatalf("payload mismatch: %+v", p)
	}
}
