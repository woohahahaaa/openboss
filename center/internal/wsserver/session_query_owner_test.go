package wsserver

import (
	"context"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// Owner-pinned host queries: once a session has a pairing record the query
// must reach that ONE eye. The legacy host pin picked any eye of the host
// group (and a missing pairing fell through to the broadcast race), so a
// same-host eye that does not serve the session could answer a null session
// and fake a not_found — the sheet turned that into a deletion.

// stampPairedEye records a pairing the same way observe() would.
func stampPairedEye(s *Server, sessionID string, eye *conn, directory string) {
	s.setDir(sessionID, directory)
	s.pairedEyeMu.Lock()
	st := &pairedEyeState{
		pairedEye:           eye,
		pairedEyeObservedAt: s.now(),
		latestByEye:         make(map[*conn]observedEvent),
		firstSeenByEye:      make(map[*conn]time.Time),
	}
	st.firstSeenByEye[eye] = s.now()
	s.pairedEyeStates[sessionID] = st
	s.sessionPairedEye[sessionID] = eye
	s.pairedEyeMu.Unlock()
}

// TestRequestSessionGetForHostAsksOnlyThePairedOwner asserts the query is
// delivered to the paired eye alone; the foreign same-host eye never sees it.
func TestRequestSessionGetForHostAsksOnlyThePairedOwner(t *testing.T) {
	s := New(Config{})
	wsOwner := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "owner"})
	wsForeign := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "foreign"})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}
	stampPairedEye(s, "S1", s.active["opencode"][0], "/a")

	want := &protocol.OCSession{ID: "S1"}
	result := make(chan *protocol.OCSession, 1)
	errCh := make(chan error, 1)
	go func() {
		sess, err := s.RequestSessionGetForHost(context.Background(), testStampedHost, "opencode", "S1")
		if err != nil {
			errCh <- err
			return
		}
		result <- sess
	}()

	env := readFrame(t, wsOwner, "owner query")
	if env.Type != protocol.FrameOCSessionGet {
		t.Fatalf("owner frame type = %q, want oc.session.get", env.Type)
	}
	expectSilence(t, wsForeign, "foreign workspace eye")
	registerOCSessionGetAck(t, wsOwner, env, want)

	select {
	case sess := <-result:
		if sess == nil || sess.ID != "S1" {
			t.Fatalf("session = %+v, want S1 from the paired owner", sess)
		}
	case err := <-errCh:
		t.Fatalf("RequestSessionGetForHost: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("RequestSessionGetForHost timed out")
	}
}

// TestRequestSessionGetForHostOwnerErrorIsFinal asserts an error reply from
// the paired owner is returned as-is: Center must not re-ask another eye
// (whose null session would be read as not_found).
func TestRequestSessionGetForHostOwnerErrorIsFinal(t *testing.T) {
	s := New(Config{})
	wsOwner := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "owner"})
	wsForeign := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "foreign"})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}
	stampPairedEye(s, "S1", s.active["opencode"][0], "/a")

	result := make(chan error, 1)
	go func() {
		_, err := s.RequestSessionGetForHost(context.Background(), testStampedHost, "opencode", "S1")
		result <- err
	}()

	env := readFrame(t, wsOwner, "owner query")
	if err := wsOwner.WriteJSON(eventEnvelope("opencode", testStampedHost, protocol.EventError, map[string]any{
		"reason":    "capability.error",
		"message":   "out-of-scope value from get.session_info",
		"requestID": env.ID,
	})); err != nil {
		t.Fatalf("owner error reply: %v", err)
	}
	expectSilence(t, wsForeign, "foreign workspace eye")

	select {
	case err := <-result:
		if err == nil {
			t.Fatal("owner error reply must surface as an error")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("RequestSessionGetForHost did not settle on the owner's error")
	}
}
