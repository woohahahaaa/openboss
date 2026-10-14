package wsserver

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// "No eye can serve" must surface as an ERROR from RequestSessionGetForHost,
// never as (nil, nil): the app's QuerySession hook maps any error to the poll
// result "error", while a null session would be read as a real not_found and
// start the consecutive-not-found → deleted path against a session nobody
// could answer for. The canvas then counts three such errors and writes its
// terminal state — driven by the session's own unanswered polls, not by a
// fallback eye's answer.

// TestRequestSessionGetForHostNoEyeIsAnError asserts that with no connection
// for the requested agent at all, the host-scoped query fails (the broadcast
// has nothing to reach) instead of fabricating a not_found.
func TestRequestSessionGetForHostNoEyeIsAnError(t *testing.T) {
	s := New(Config{})

	sess, err := s.RequestSessionGetForHost(context.Background(), "h1", "opencode", "S1")

	if err == nil {
		t.Fatalf("RequestSessionGetForHost = (%+v, nil), want an error when no eye can serve", sess)
	}
	if sess != nil {
		t.Fatalf("session = %+v, want nil alongside the error", sess)
	}
}

// TestRequestSessionGetForHostForeignAgentIsAnError asserts the same for a
// connected eye of a DIFFERENT agent: it can never serve this session, so the
// query must error rather than ask it and trust its null.
func TestRequestSessionGetForHostForeignAgentIsAnError(t *testing.T) {
	s := New(Config{})
	mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "claude", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "foreign"})

	sess, err := s.RequestSessionGetForHost(context.Background(), testStampedHost, "opencode", "S1")

	if err == nil {
		t.Fatalf("RequestSessionGetForHost = (%+v, nil), want an error when only a foreign agent's eye is connected", sess)
	}
	if sess != nil {
		t.Fatalf("session = %+v, want nil alongside the error", sess)
	}
}

// TestRequestSessionGetForHostForeignHostNullIsNotNotFound asserts that when
// the session's own host has NO connected eye, a null session from a
// same-agent eye on another host is not authoritative: the query surfaces as
// ErrOwnerUnreachable (→ the app's "error" result), not as (nil, nil).
func TestRequestSessionGetForHostForeignHostNullIsNotNotFound(t *testing.T) {
	// Given — only a same-agent eye on h2 is connected, selected and willing
	// to answer; nothing is connected on the session's host h1.
	s := New(Config{})
	wsH2 := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: "h2", EyeProcessId: 200, ParentProcessId: 9100, Directory: "/b", EyeInstanceID: "e2"})
	if !s.SelectProcessInGroup("opencode", "h2", 200) {
		t.Fatal("select h2 failed")
	}

	// When — the h1 session is polled and the foreign eye answers "no such
	// session".
	resCh := make(chan struct {
		sess *protocol.OCSession
		err  error
	}, 1)
	go func() {
		sess, err := s.RequestSessionGetForHost(context.Background(), "h1", "opencode", "S1")
		resCh <- struct {
			sess *protocol.OCSession
			err  error
		}{sess, err}
	}()
	env := readFrame(t, wsH2, "foreign host query")
	registerOCSessionGetAck(t, wsH2, env, nil)

	// Then — error, not not_found.
	select {
	case res := <-resCh:
		if !errors.Is(res.err, ErrOwnerUnreachable) {
			t.Fatalf("RequestSessionGetForHost error = %v, want ErrOwnerUnreachable", res.err)
		}
		if res.sess != nil {
			t.Fatalf("session = %+v, want nil (the foreign host's null is not authoritative)", res.sess)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("RequestSessionGetForHost did not settle")
	}
}
