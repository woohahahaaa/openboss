package wsserver

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// registerOCSessionGetAck feeds Center the eye's response to an oc.session.get
// query: ack with the session when present, ack with a null session otherwise.
func registerOCSessionGetAck(t *testing.T, ws *websocket.Conn, env protocol.Envelope, session *protocol.OCSession) {
	t.Helper()
	detail := map[string]any{"taskType": "oc.session.get", "requestID": env.ID}
	if session != nil {
		raw, err := json.Marshal(session)
		if err != nil {
			t.Fatalf("marshal session: %v", err)
		}
		detail["session"] = json.RawMessage(raw)
	}
	if err := ws.WriteJSON(eventEnvelope("opencode", testStampedHost, protocol.EventAck, detail)); err != nil {
		t.Fatalf("ack session.get: %v", err)
	}
}

// TestRequestSessionGetPrefersLastCommunicatingEye asserts the poll query is
// pinned to the eye the session last talked to. The wrong-directory eye (the
// one that does NOT own the session) would answer null if it received the
// broadcast — the paired-eye pin must keep it out of the race entirely.
func TestRequestSessionGetPrefersLastCommunicatingEye(t *testing.T) {
	s := New(Config{})
	// Same opencode process, two workspace eyes /a and /b.
	wsA := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1"})
	wsB := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "b2"})
	_ = wsA
	_ = wsB
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}
	// The session last communicated through the /b eye: stamp a pairing
	// record the same way observe() would (setDir + paired-eye state).
	s.setDir("S1", "/b")
	b := s.active["opencode"][1]
	s.pairedEyeMu.Lock()
	st := &pairedEyeState{
		pairedEye:           b,
		pairedEyeObservedAt: s.now(),
		latestByEye:         make(map[*conn]observedEvent),
		firstSeenByEye:      make(map[*conn]time.Time),
	}
	st.firstSeenByEye[b] = s.now()
	s.pairedEyeStates["S1"] = st
	s.sessionPairedEye["S1"] = b
	s.pairedEyeMu.Unlock()

	want := &protocol.OCSession{ID: "S1"}
	result := make(chan *protocol.OCSession, 1)
	errCh := make(chan error, 1)
	go func() {
		sess, err := s.RequestSessionGet(context.Background(), "opencode", "S1")
		if err != nil {
			errCh <- err
			return
		}
		result <- sess
	}()

	env := readFrame(t, wsB, "query on /b eye")
	if env.Type != protocol.FrameOCSessionGet {
		t.Fatalf("frame type = %q, want oc.session.get", env.Type)
	}
	registerOCSessionGetAck(t, wsB, env, want)
	select {
	case sess := <-result:
		if sess == nil || sess.ID != "S1" {
			t.Fatalf("session = %+v, want S1 from /b eye", sess)
		}
	case err := <-errCh:
		t.Fatalf("RequestSessionGet: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("RequestSessionGet timed out")
	}
}

// TestRequestSessionGetDirectoryFallbackWithoutPairingRecord asserts the
// query pins to the eye whose workspace directory matches the session's even
// when no pairing record exists (pair-mode OFF path).
func TestRequestSessionGetDirectoryFallbackWithoutPairingRecord(t *testing.T) {
	s := New(Config{})
	wsA := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1"})
	wsB := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "b2"})
	_ = wsA
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}
	// Session directory recorded (by hook or event) but no pairing record.
	s.setDir("S1", "/b")

	want := &protocol.OCSession{ID: "S1"}
	result := make(chan *protocol.OCSession, 1)
	errCh := make(chan error, 1)
	go func() {
		sess, err := s.RequestSessionGet(context.Background(), "opencode", "S1")
		if err != nil {
			errCh <- err
			return
		}
		result <- sess
	}()

	env := readFrame(t, wsB, "query on /b eye")
	if env.Type != protocol.FrameOCSessionGet {
		t.Fatalf("frame type = %q, want oc.session.get", env.Type)
	}
	// The /b eye holds the session; the /a eye never receives the query.
	registerOCSessionGetAck(t, wsB, env, want)
	select {
	case sess := <-result:
		if sess == nil || sess.ID != "S1" {
			t.Fatalf("session = %+v, want S1", sess)
		}
	case err := <-errCh:
		t.Fatalf("RequestSessionGet: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("RequestSessionGet timed out")
	}
}

// TestRequestSessionGetFallsBackToBroadcastWithoutHints asserts a session
// with no pairing record and no directory keeps the legacy broadcast path:
// the query reaches every connected eye of the selected process and the
// first answer wins.
func TestRequestSessionGetFallsBackToBroadcastWithoutHints(t *testing.T) {
	s := New(Config{})
	wsA := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1"})
	wsB := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "b2"})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}

	want := &protocol.OCSession{ID: "S1"}
	result := make(chan *protocol.OCSession, 1)
	errCh := make(chan error, 1)
	go func() {
		sess, err := s.RequestSessionGet(context.Background(), "opencode", "S1")
		if err != nil {
			errCh <- err
			return
		}
		result <- sess
	}()

	env := readFrame(t, wsA, "broadcast to /a eye")
	if env.Type != protocol.FrameOCSessionGet {
		t.Fatalf("/a frame type = %q, want oc.session.get", env.Type)
	}
	registerOCSessionGetAck(t, wsA, env, want)

	// The /b eye also receives the broadcast (legacy behaviour): drain it so
	// it cannot later write into the closed socket.
	envB := readFrame(t, wsB, "broadcast to /b eye")
	registerOCSessionGetAck(t, wsB, envB, want)

	select {
	case sess := <-result:
		if sess == nil || sess.ID != "S1" {
			t.Fatalf("session = %+v, want S1", sess)
		}
	case err := <-errCh:
		t.Fatalf("RequestSessionGet: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("RequestSessionGet timed out")
	}
}