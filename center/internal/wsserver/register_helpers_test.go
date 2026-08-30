package wsserver

// Test-only helpers shared between register-focused test files. Auth_test
// used to host them; once auth was removed the helpers still needed a
// home for policy_test to keep working. Kept deliberately small.

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gorilla/websocket"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// dialEye opens a raw eye connection to s without completing the
// register handshake, so the test can send an arbitrary register frame.
func dialEye(t *testing.T, s *Server) *websocket.Conn {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.handleEye(w, r)
	}))
	t.Cleanup(srv.Close)
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+eyePath, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { _ = ws.Close() })
	return ws
}

// sendRegister writes one register frame and returns the first frame Center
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