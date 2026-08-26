package wsserver

import (
	"context"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

func TestSendToOwnerRequestWaitsForReminderAck(t *testing.T) {
	s := New(Config{})
	owner := mustRegisterBridge(t, s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, ParentProcessId: 20, Directory: "/a", BridgeInstanceID: "owner"})
	if !s.SelectProcess("opencode", 10) {
		t.Fatal("selection failed")
	}
	other := mustRegisterBridge(t, s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, ParentProcessId: 20, Directory: "/b", BridgeInstanceID: "other"})
	s.setOwner("S1", s.active["opencode"][0])

	result := make(chan error, 1)
	go func() {
		_, err := s.SendToOwnerRequest(context.Background(), "S1", "req-1", protocol.FrameRemind, protocol.RemindPayload{SessionID: "S1", Text: "hi", RequestID: "req-1"})
		result <- err
	}()

	remind := readFrame(t, owner, "reminder")
	if remind.ID != "req-1" || remind.Type != protocol.FrameRemind {
		t.Fatalf("reminder = %+v", remind)
	}
	expectSilence(t, other, "non-owner")
	if err := owner.WriteJSON(protocol.Envelope{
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

func TestSendToOwnerRequestReturnsCorrelatedBridgeError(t *testing.T) {
	s := New(Config{})
	owner := mustRegisterBridge(t, s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, ParentProcessId: 20, Directory: "/a", BridgeInstanceID: "owner"})
	if !s.SelectProcess("opencode", 10) {
		t.Fatal("selection failed")
	}
	s.setOwner("S1", s.active["opencode"][0])
	result := make(chan error, 1)
	go func() {
		_, err := s.SendToOwnerRequest(context.Background(), "S1", "req-2", protocol.FrameRemind, protocol.RemindPayload{SessionID: "S1", Text: "hi", RequestID: "req-2"})
		result <- err
	}()
	remind := readFrame(t, owner, "reminder")
	if err := owner.WriteJSON(protocol.Envelope{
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

func TestPendingOwnerRequestFailsWhenSocketDisconnects(t *testing.T) {
	s := New(Config{})
	owner := mustRegisterBridge(t, s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, ParentProcessId: 20, Directory: "/a", BridgeInstanceID: "owner"})
	if !s.SelectProcess("opencode", 10) {
		t.Fatal("selection failed")
	}
	s.setOwner("S1", s.active["opencode"][0])
	result := make(chan error, 1)
	go func() {
		_, err := s.SendToOwnerRequest(context.Background(), "S1", "req-3", protocol.FrameRemind, protocol.RemindPayload{SessionID: "S1", Text: "hi", RequestID: "req-3"})
		result <- err
	}()
	_ = readFrame(t, owner, "reminder")
	if err := owner.Close(); err != nil {
		t.Fatalf("close owner: %v", err)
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
	owner := mustRegisterBridge(t, s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, ParentProcessId: 20, Directory: "/a", BridgeInstanceID: "owner"})
	s.setOwner("S1", s.active["opencode"][0])
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	_, err := s.SendToOwnerRequest(ctx, "S1", "req-timeout", protocol.FrameRemind, protocol.RemindPayload{SessionID: "S1", Text: "hi", RequestID: "req-timeout"})
	if err == nil {
		t.Fatal("timeout request returned nil error")
	}
	if got := len(s.pending); got != 0 {
		t.Fatalf("pending requests after timeout = %d, want 0", got)
	}
	_ = owner
}

func TestBossPauseSendsAckAfterCallback(t *testing.T) {
	called := make(chan string, 1)
	s := New(Config{OnBossPause: func(p protocol.BossPauseToolPayload) { called <- p.SessionID }})
	owner := mustRegisterBridge(t, s, protocol.RegisterPayload{Agent: "opencode", BridgeProcessId: 10, ParentProcessId: 20, Directory: "/a", BridgeInstanceID: "owner"})
	if !s.SelectProcess("opencode", 10) {
		t.Fatal("selection failed")
	}
	if err := owner.WriteJSON(protocol.Envelope{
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
	ack := readFrame(t, owner, "pause ack")
	if ack.Type != protocol.FrameBossPauseAck || ack.ID != "pause-1" {
		t.Fatalf("ack = %+v", ack)
	}
}
