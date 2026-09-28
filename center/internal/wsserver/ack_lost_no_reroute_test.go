package wsserver

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// TestSendToPairedEyeRequestTimeoutDoesNotReRoute pins the at-least-once
// guard: when the correlated wait on the paired eye times out (the frame WAS
// written and may already have executed), the request must fail without
// re-sending it to another live eye of the same process — a second eye would
// re-execute a command the first eye may have applied (e.g. a duplicate
// reminder text in the session).
func TestSendToPairedEyeRequestTimeoutDoesNotReRoute(t *testing.T) {
	s := New(Config{})
	regA := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1"}
	regB := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "b2"}
	wsA := mustRegisterEye(t, s, regA)
	wsB := mustRegisterEye(t, s, regB)
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}
	writeEvent(t, wsA, protocol.EventAgentTextOutput, "S1", protocol.ActiveTextDetail{})
	waitPairedEye(t, s, "S1", "b1")

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_, err := s.SendToPairedEyeRequest(ctx, "S1", "req-timeout", protocol.FrameSendMessage, protocol.SendMessagePayload{
		SessionID: "S1", TaskID: "req-timeout", Type: "test", Content: "hi",
	})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("timeout request error = %v, want context.DeadlineExceeded", err)
	}
	// b1 got the frame (it was written); b2 must have received nothing.
	if got := readFrame(t, wsA, "paired eye b1"); got.Type != protocol.FrameSendMessage {
		t.Fatalf("b1 frame type = %q, want send.message", got.Type)
	}
	expectSilence(t, wsB, "non-paired eye b2 after timeout")
}

// TestSendToPairedEyeRequestDisconnectDoesNotReRoute pins the same guard for
// the disconnect flavor: the eye answered nothing and its socket died while
// the request was in flight. The frame was written, so the failure must
// surface as an error instead of silently re-sending to the fallback eye.
func TestSendToPairedEyeRequestDisconnectDoesNotReRoute(t *testing.T) {
	s := New(Config{})
	regA := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "b1"}
	regB := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "b2"}
	wsA := mustRegisterEye(t, s, regA)
	wsB := mustRegisterEye(t, s, regB)
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}
	writeEvent(t, wsA, protocol.EventAgentTextOutput, "S1", protocol.ActiveTextDetail{})
	waitPairedEye(t, s, "S1", "b1")

	result := make(chan error, 1)
	go func() {
		_, err := s.SendToPairedEyeRequest(context.Background(), "S1", "req-disc", protocol.FrameSendMessage, protocol.SendMessagePayload{
			SessionID: "S1", TaskID: "req-disc", Type: "test", Content: "hi",
		})
		result <- err
	}()
	if got := readFrame(t, wsA, "paired eye b1"); got.Type != protocol.FrameSendMessage {
		t.Fatalf("b1 frame type = %q, want send.message", got.Type)
	}
	_ = wsA.Close()
	select {
	case err := <-result:
		if err == nil {
			t.Fatal("disconnect request returned nil error")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("disconnect request never returned")
	}
	expectSilence(t, wsB, "non-paired eye b2 after disconnect")
}
