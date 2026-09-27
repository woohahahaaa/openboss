package wsserver

import (
	"context"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// TestRequestSessionGetForHostPinsToHost asserts a host-scoped query reaches
// only the eye registered on that host. Two hosts running the same agent can
// legitimately carry the same session ID, so the agent-scoped path alone
// cannot tell them apart — without the host pin the wrong machine's eye could
// answer (or fake a not_found).
func TestRequestSessionGetForHostPinsToHost(t *testing.T) {
	s := New(Config{})
	wsH1 := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: "h1", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "e1"})
	wsH2 := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: "h2", EyeProcessId: 200, ParentProcessId: 9100, Directory: "/b", EyeInstanceID: "e2"})
	// The ack only resolves from a selected connection: select the h2 host group.
	if !s.SelectProcessInGroup("opencode", "h2", 200) {
		t.Fatal("select h2 failed")
	}

	want := &protocol.OCSession{ID: "S1"}
	result := make(chan *protocol.OCSession, 1)
	errCh := make(chan error, 1)
	go func() {
		sess, err := s.RequestSessionGetForHost(context.Background(), "h2", "opencode", "S1")
		if err != nil {
			errCh <- err
			return
		}
		result <- sess
	}()

	env := readFrame(t, wsH2, "query pinned to h2")
	if env.Type != protocol.FrameOCSessionGet {
		t.Fatalf("h2 frame type = %q, want oc.session.get", env.Type)
	}
	registerOCSessionGetAck(t, wsH2, env, want)
	// The other host's eye must never see the host-scoped query.
	expectSilence(t, wsH1, "h1 eye")

	select {
	case sess := <-result:
		if sess == nil || sess.ID != "S1" {
			t.Fatalf("session = %+v, want S1 from h2 eye", sess)
		}
	case err := <-errCh:
		t.Fatalf("RequestSessionGetForHost: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("RequestSessionGetForHost timed out")
	}
}
