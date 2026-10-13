package wsserver

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// Recorded-owner routing: a session's eyeID column (Config.SessionEye → the
// Session Sheet) names the ONE eye whose answer — including a null session —
// is authoritative. These tests pin that the recorded owner is asked even when
// the legacy pairing record names another eye of the same agent+host, and that
// a fallback eye's null answer is never mistaken for a real not_found.

// testConnByInstance returns the tracked conn of one registered test eye.
func testConnByInstance(t *testing.T, s *Server, eyeInstanceID string) *conn {
	t.Helper()
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, c := range s.active["opencode"] {
		if c.register != nil && c.register.EyeInstanceID == eyeInstanceID {
			return c
		}
	}
	t.Fatalf("no opencode eye named %s", eyeInstanceID)
	return nil
}

// ownerEyeConfig is the recorded-owner resolver used by the tests below.
func ownerEyeConfig(ownerEyeID string) Config {
	return Config{SessionEye: func(sessionID string) string {
		if sessionID == "S1" {
			return ownerEyeID
		}
		return ""
	}}
}

// TestRequestSessionGetForHostAsksTheRecordedOwnerEye asserts the query goes
// to the connection registered with the session's recorded eyeID, even though
// another same-agent+host eye carries the legacy pairing record.
func TestRequestSessionGetForHostAsksTheRecordedOwnerEye(t *testing.T) {
	// Given — the recorded owner and a legacy paired eye of the same
	// agent+host process are both connected and selected.
	s := New(ownerEyeConfig("owner-eye"))
	wsOwner := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "owner", EyeID: "owner-eye"})
	wsOther := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "other", EyeID: "other-eye"})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}
	stampPairedEye(s, "S1", testConnByInstance(t, s, "other"), "/b")

	// When — the session is polled by its host/agent/session identity triple.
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

	// Then — only the recorded owner sees the query and answers it.
	env := readFrame(t, wsOwner, "recorded owner query")
	if env.Type != protocol.FrameOCSessionGet {
		t.Fatalf("owner frame type = %q, want oc.session.get", env.Type)
	}
	expectSilence(t, wsOther, "legacy paired eye")
	registerOCSessionGetAck(t, wsOwner, env, want)

	select {
	case sess := <-result:
		if sess == nil || sess.ID != "S1" {
			t.Fatalf("session = %+v, want S1 from the recorded owner", sess)
		}
	case err := <-errCh:
		t.Fatalf("RequestSessionGetForHost: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("RequestSessionGetForHost timed out")
	}
}

// TestRequestSessionGetForHostRecordedOwnerNullIsAuthoritative asserts a NULL
// session from the recorded owner is a real not_found: (nil, nil), no fallback
// eye asked.
func TestRequestSessionGetForHostRecordedOwnerNullIsAuthoritative(t *testing.T) {
	// Given — the recorded owner and a legacy paired eye are both connected.
	s := New(ownerEyeConfig("owner-eye"))
	wsOwner := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "owner", EyeID: "owner-eye"})
	wsOther := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "other", EyeID: "other-eye"})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}
	stampPairedEye(s, "S1", testConnByInstance(t, s, "other"), "/b")

	// When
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

	env := readFrame(t, wsOwner, "recorded owner query")
	registerOCSessionGetAck(t, wsOwner, env, nil)
	expectSilence(t, wsOther, "legacy paired eye")

	// Then — the owner's null is final: neither an error nor a fallback poll.
	select {
	case sess := <-result:
		if sess != nil {
			t.Fatalf("session = %+v, want nil (the owner's null is authoritative)", sess)
		}
	case err := <-errCh:
		t.Fatalf("RequestSessionGetForHost = %v, want (nil, nil)", err)
	case <-time.After(2 * time.Second):
		t.Fatal("RequestSessionGetForHost timed out")
	}
}

// TestRequestSessionGetForHostFallbackNullIsOwnerUnreachable asserts a
// fallback eye's null answer is never read as not_found: with the recorded
// owner disconnected (no connection matches its eyeID) the answer surfaces as
// ErrOwnerUnreachable, so the caller keeps the session and retries later.
func TestRequestSessionGetForHostFallbackNullIsOwnerUnreachable(t *testing.T) {
	// Given — the sheet recorded an owner eye that has no live connection,
	// and a same-host eye is the only one reachable.
	s := New(ownerEyeConfig("owner-eye"))
	s.sleep = func(time.Duration) {} // the 1s owner-lookup retries run instantly
	wsFallback := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "fallback", EyeID: "fallback-eye"})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}

	// When — the poller asks and the fallback answers null.
	resCh := make(chan struct {
		sess *protocol.OCSession
		err  error
	}, 1)
	go func() {
		sess, err := s.RequestSessionGetForHost(context.Background(), testStampedHost, "opencode", "S1")
		resCh <- struct {
			sess *protocol.OCSession
			err  error
		}{sess, err}
	}()

	env := readFrame(t, wsFallback, "host fallback query")
	registerOCSessionGetAck(t, wsFallback, env, nil)

	// Then — the unverifiable null is reported as ErrOwnerUnreachable.
	select {
	case res := <-resCh:
		if !errors.Is(res.err, ErrOwnerUnreachable) {
			t.Fatalf("RequestSessionGetForHost error = %v, want ErrOwnerUnreachable", res.err)
		}
		if res.sess != nil {
			t.Fatalf("session = %+v, want nil (the fallback answer is not authoritative)", res.sess)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("RequestSessionGetForHost did not settle")
	}
}

// TestRequestSessionGetForHostRecordedOwnerErrorIsFinal asserts an error frame
// from the recorded owner is returned as-is: Center must not re-ask another
// eye, whose null session would be read as not_found.
func TestRequestSessionGetForHostRecordedOwnerErrorIsFinal(t *testing.T) {
	// Given — the recorded owner and a legacy paired eye are both connected.
	s := New(ownerEyeConfig("owner-eye"))
	wsOwner := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "owner", EyeID: "owner-eye"})
	wsOther := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "other", EyeID: "other-eye"})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}
	stampPairedEye(s, "S1", testConnByInstance(t, s, "other"), "/b")

	// When — the owner answers with a capability error frame.
	resCh := make(chan struct {
		sess *protocol.OCSession
		err  error
	}, 1)
	go func() {
		sess, err := s.RequestSessionGetForHost(context.Background(), testStampedHost, "opencode", "S1")
		resCh <- struct {
			sess *protocol.OCSession
			err  error
		}{sess, err}
	}()

	env := readFrame(t, wsOwner, "recorded owner query")
	if err := wsOwner.WriteJSON(eventEnvelope("opencode", testStampedHost, protocol.EventError, map[string]any{
		"reason":    "capability.error",
		"message":   "out-of-scope value from get.session_info",
		"requestID": env.ID,
	})); err != nil {
		t.Fatalf("owner error reply: %v", err)
	}
	expectSilence(t, wsOther, "legacy paired eye")

	// Then — the owner's error is final and no fallback eye is asked.
	select {
	case res := <-resCh:
		if res.err == nil {
			t.Fatal("owner error reply must surface as an error")
		}
		if res.sess != nil {
			t.Fatalf("session = %+v, want nil alongside the owner's error", res.sess)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("RequestSessionGetForHost did not settle on the owner's error")
	}
}
