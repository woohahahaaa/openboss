package wsserver

// Test-only helpers shared between register-focused test files. Auth_test
// used to host them; once auth was removed the helpers still needed a
// home for policy_test to keep working. Kept deliberately small.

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

// eventEnvelope builds a valid unified EYE → Center envelope for tests. The
// required-field contract (time/host/agentType/event.type/event.detail) is
// satisfied with stable defaults for the connection-level fields when the
// caller omits them.
func eventEnvelope(agentType, host, eventType string, detail any) protocol.EventEnvelope {
	if agentType == "" {
		agentType = "opencode"
	}
	if host == "" {
		host = "test-host"
	}
	raw, err := json.Marshal(detail)
	if err != nil {
		panic(err)
	}
	return protocol.EventEnvelope{
		Time:      time.Now().UnixMilli(),
		Host:      host,
		AgentType: agentType,
		Event: protocol.Event{Type: eventType, Detail: raw},
	}
}

// sendRegister writes one register event and returns the first frame Center
// replies with.
func sendRegister(t *testing.T, ws *websocket.Conn, reg protocol.RegisterPayload) protocol.Envelope {
	t.Helper()
	if err := ws.WriteJSON(eventEnvelope(reg.Agent, string(reg.HostID), protocol.EventRegister, reg)); err != nil {
		t.Fatalf("write register: %v", err)
	}
	return readFrame(t, ws, "register reply")
}

// testStampedHost is the host eventEnvelope stamps when the caller omits one;
// production selects by the real hostID, tests by this stamped host.
const testStampedHost = "test-host"

// selectTestEye selects the eye group of the stamped test host, mirroring
// production's SelectProcessInGroup(agent, hostID, pid).
func selectTestEye(s *Server, agent string, pid int) bool {
	return s.SelectProcessInGroup(agent, testStampedHost, pid)
}