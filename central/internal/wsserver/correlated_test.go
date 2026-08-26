package wsserver

import (
	"context"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

func TestSendToServingBridgeRequestWaitsForReminderAck(t *testing.T) {
	s := New(Config{})
	servingBridge := mustRegisterBridge(t, s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, ParentProcessId: 20, Directory: "/a", BridgeInstanceID: "serving-bridge"})
	if !s.SelectProcess("opencode", 10) {
		t.Fatal("selection failed")
	}
	other := mustRegisterBridge(t, s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, ParentProcessId: 20, Directory: "/b", BridgeInstanceID: "other"})
	s.setServingBridge("S1", s.active["opencode"][0])

	result := make(chan error, 1)
	go func() {
		_, err := s.SendToServingBridgeRequest(context.Background(), "S1", "req-1", protocol.FrameRemind, protocol.RemindPayload{SessionID: "S1", Text: "hi", RequestID: "req-1"})
		result <- err
	}()

	remind := readFrame(t, servingBridge, "reminder")
	if remind.ID != "req-1" || remind.Type != protocol.FrameRemind {
		t.Fatalf("reminder = %+v", remind)
	}
	expectSilence(t, other, "non-serving bridge")
	if err := servingBridge.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameRemindAck,
		ID:      remind.ID,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.RemindAckPayload{SessionID: "S1", RequestID: "req-1"}),
	}); err != nil {
		t.Fatalf("ack: %v", err)
	}
	if err := <-result; err != nil {
		t.Fatalf("request: %v", err)
	}
}

func TestSendToServingBridgeRequestReturnsCorrelatedBridgeError(t *testing.T) {
	s := New(Config{})
	servingBridge := mustRegisterBridge(t, s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, ParentProcessId: 20, Directory: "/a", BridgeInstanceID: "serving-bridge"})
	if !s.SelectProcess("opencode", 10) {
		t.Fatal("selection failed")
	}
	s.setServingBridge("S1", s.active["opencode"][0])
	result := make(chan error, 1)
	go func() {
		_, err := s.SendToServingBridgeRequest(context.Background(), "S1", "req-2", protocol.FrameRemind, protocol.RemindPayload{SessionID: "S1", Text: "hi", RequestID: "req-2"})
		result <- err
	}()
	remind := readFrame(t, servingBridge, "reminder")
	if err := servingBridge.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameError,
		ID:      remind.ID,
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.ErrorPayload{Code: "oc.prompt_async_failed", Message: "rejected"}),
	}); err != nil {
		t.Fatalf("error: %v", err)
	}
	err := <-result
	if err == nil || err.Error() != "oc.prompt_async_failed: rejected" {
		t.Fatalf("request error = %v", err)
	}
}

func TestPendingServingBridgeRequestFailsWhenSocketDisconnects(t *testing.T) {
	s := New(Config{})
	servingBridge := mustRegisterBridge(t, s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, ParentProcessId: 20, Directory: "/a", BridgeInstanceID: "serving-bridge"})
	if !s.SelectProcess("opencode", 10) {
		t.Fatal("selection failed")
	}
	s.setServingBridge("S1", s.active["opencode"][0])
	result := make(chan error, 1)
	go func() {
		_, err := s.SendToServingBridgeRequest(context.Background(), "S1", "req-3", protocol.FrameRemind, protocol.RemindPayload{SessionID: "S1", Text: "hi", RequestID: "req-3"})
		result <- err
	}()
	_ = readFrame(t, servingBridge, "reminder")
	if err := servingBridge.Close(); err != nil {
		t.Fatalf("close serving bridge: %v", err)
	}
	select {
	case err := <-result:
		if err == nil || err.Error() != "disconnect: bridge disconnected" {
			t.Fatalf("disconnect error = %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("pending request was not cleaned up")
	}
}

func TestPendingRequestIsRemovedAfterContextTimeout(t *testing.T) {
	s := New(Config{})
	servingBridge := mustRegisterBridge(t, s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, ParentProcessId: 20, Directory: "/a", BridgeInstanceID: "serving-bridge"})
	s.setServingBridge("S1", s.active["opencode"][0])
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	_, err := s.SendToServingBridgeRequest(ctx, "S1", "req-timeout", protocol.FrameRemind, protocol.RemindPayload{SessionID: "S1", Text: "hi", RequestID: "req-timeout"})
	if err == nil {
		t.Fatal("timeout request returned nil error")
	}
	if got := len(s.pending); got != 0 {
		t.Fatalf("pending requests after timeout = %d, want 0", got)
	}
	_ = servingBridge
}

func TestBossPauseSendsAckAfterCallback(t *testing.T) {
	called := make(chan string, 1)
	s := New(Config{OnBossPause: func(p protocol.BossPauseToolPayload) { called <- p.SessionID }})
	servingBridge := mustRegisterBridge(t, s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, ParentProcessId: 20, Directory: "/a", BridgeInstanceID: "serving-bridge"})
	if !s.SelectProcess("opencode", 10) {
		t.Fatal("selection failed")
	}
	if err := servingBridge.WriteJSON(protocol.Envelope{
		Type:    protocol.FrameToolBossPause,
		ID:      "pause-1",
		TS:      protocol.Now(),
		Payload: mustMarshal(protocol.BossPauseToolPayload{SessionID: "S1"}),
	}); err != nil {
		t.Fatalf("pause: %v", err)
	}
	if got := <-called; got != "S1" {
		t.Fatalf("callback session = %q", got)
	}
	ack := readFrame(t, servingBridge, "pause ack")
	if ack.Type != protocol.FrameBossPauseAck || ack.ID != "pause-1" {
		t.Fatalf("ack = %+v", ack)
	}
}
