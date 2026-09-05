package wsserver

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/debuglog"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// TestErrorReplyFromUnselectedPairedEyeResolvesAndNamesCommand pins two
// properties of the error path: (a) an error reply from the paired eye must
// reach its waiter even when that eye is not the "selected" conn (selection
// gates business state, not diagnostic replies) — the caller sees the decoded
// failure, never a false timeout; (b) the attributed activity row names the
// failed command (taskType suffix) and carries the sessionID.
func TestErrorReplyFromUnselectedPairedEyeResolvesAndNamesCommand(t *testing.T) {
	dl := debuglog.New("")
	s := New(Config{DebugLog: dl})
	pairedEye := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, ParentProcessId: 20, Directory: "/a", EyeInstanceID: "paired-eye"})
	// Deliberately NOT selecting this process: the pinned-request conn-pin
	// check must be the only gate for the reply (resolveError).
	s.setPairedEye("S1", s.active["opencode"][0])

	result := make(chan error, 1)
	go func() {
		_, err := s.SendToPairedEyeRequest(context.Background(), "S1", "req-uns", protocol.FrameAbort, protocol.AbortPayload{SessionID: "S1"})
		result <- err
	}()
	remind := readFrame(t, pairedEye, protocol.FrameAbort)
	if err := pairedEye.WriteJSON(eventEnvelope("opencode", "test-host", protocol.EventError, map[string]any{
		"reason":    "capability.unsupported",
		"message":   "chatgpt: no control-plane API to abort or stop a Codex session",
		"requestID": remind.ID,
	})); err != nil {
		t.Fatalf("error frame: %v", err)
	}

	select {
	case err := <-result:
		if err == nil {
			t.Fatal("SendToPairedEyeRequest returned nil error for capability.unsupported")
		}
		if !strings.Contains(err.Error(), "capability.unsupported") {
			t.Fatalf("err = %v; want decoded capability.unsupported failure", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("request was not resolved by the error reply (selection gate swallowed it)")
	}

	var ev debuglog.DebugEvent
	waitFor(t, func() bool {
		for _, e := range dl.List(20) {
			if e.SessionID == "S1" && e.Kind == debuglog.KindResult && e.Type == debuglog.TypeResultError {
				ev = e
				return true
			}
		}
		return false
	}, "attributed KindResult failure row")
	if ev.Detail != "命令执行失败：chatgpt: no control-plane API to abort or stop a Codex session（capability.unsupported，命令 send.abort）" {
		t.Fatalf("ev.Detail = %q; want command-named unsupported failure detail", ev.Detail)
	}
	for _, e := range dl.List(50) {
		if e.Type == debuglog.TypeResultTimeout {
			t.Fatalf("unexpected timeout row %+v — error reply must resolve, not time out", e)
		}
	}
}

func TestSendToPairedEyeRequestWaitsForMessageAck(t *testing.T) {
	s := New(Config{})
	pairedEye := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, ParentProcessId: 20, Directory: "/a", EyeInstanceID: "paired-eye"})
	if !selectTestEye(s, "opencode", 10) {
		t.Fatal("selection failed")
	}
	other := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, ParentProcessId: 20, Directory: "/b", EyeInstanceID: "other"})
	s.setPairedEye("S1", s.active["opencode"][0])

	result := make(chan error, 1)
	go func() {
		_, err := s.SendToPairedEyeRequest(context.Background(), "S1", "req-1", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", TaskID: "req-1", Type: "reminder", Content: "hi"})
		result <- err
	}()

	remind := readFrame(t, pairedEye, "reminder")
	if remind.ID != "req-1" || remind.Type != protocol.FrameSendMessage {
		t.Fatalf("reminder = %+v", remind)
	}
	expectSilence(t, other, "non-paired eye")
	if err := pairedEye.WriteJSON(eventEnvelope("opencode", "test-host", protocol.EventAck, map[string]any{
		"taskType":  protocol.AckTaskSendMessage,
		"requestID": remind.ID,
		"sessionID": "S1",
		"taskID":    "req-1",
		"type":      "reminder",
	})); err != nil {
		t.Fatalf("ack: %v", err)
	}
	if err := <-result; err != nil {
		t.Fatalf("request: %v", err)
	}
}

func TestSendToPairedEyeRequestReturnsCorrelatedEyeError(t *testing.T) {
	s := New(Config{})
	pairedEye := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, ParentProcessId: 20, Directory: "/a", EyeInstanceID: "paired-eye"})
	if !selectTestEye(s, "opencode", 10) {
		t.Fatal("selection failed")
	}
	s.setPairedEye("S1", s.active["opencode"][0])
	result := make(chan error, 1)
	go func() {
		_, err := s.SendToPairedEyeRequest(context.Background(), "S1", "req-2", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", TaskID: "req-2", Type: "reminder", Content: "hi"})
		result <- err
	}()
	remind := readFrame(t, pairedEye, "reminder")
	if err := pairedEye.WriteJSON(eventEnvelope("opencode", "test-host", protocol.EventError, map[string]any{
		"reason":    "oc.prompt_async_failed",
		"message":   "rejected",
		"requestID": remind.ID,
	})); err != nil {
		t.Fatalf("error: %v", err)
	}
	err := <-result
	if err == nil || err.Error() != "oc.prompt_async_failed: rejected" {
		t.Fatalf("request error = %v", err)
	}
}

func TestPendingPairedEyeRequestFailsWhenSocketDisconnects(t *testing.T) {
	s := New(Config{})
	pairedEye := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, ParentProcessId: 20, Directory: "/a", EyeInstanceID: "paired-eye"})
	if !selectTestEye(s, "opencode", 10) {
		t.Fatal("selection failed")
	}
	s.setPairedEye("S1", s.active["opencode"][0])
	result := make(chan error, 1)
	go func() {
		_, err := s.SendToPairedEyeRequest(context.Background(), "S1", "req-3", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", TaskID: "req-3", Type: "reminder", Content: "hi"})
		result <- err
	}()
	_ = readFrame(t, pairedEye, "reminder")
	if err := pairedEye.Close(); err != nil {
		t.Fatalf("close paired eye: %v", err)
	}
	select {
	case err := <-result:
		if err == nil || err.Error() != "disconnect: eye disconnected" {
			t.Fatalf("disconnect error = %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("pending request was not cleaned up")
	}
}

func TestPendingRequestIsRemovedAfterContextTimeout(t *testing.T) {
	s := New(Config{})
	pairedEye := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, ParentProcessId: 20, Directory: "/a", EyeInstanceID: "paired-eye"})
	s.setPairedEye("S1", s.active["opencode"][0])
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	_, err := s.SendToPairedEyeRequest(ctx, "S1", "req-timeout", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", TaskID: "req-timeout", Type: "reminder", Content: "hi"})
	if err == nil {
		t.Fatal("timeout request returned nil error")
	}
	if got := len(s.pending); got != 0 {
		t.Fatalf("pending requests after timeout = %d, want 0", got)
	}
	_ = pairedEye
}

func TestErrorFrameOnSessionScopedRequestPassesSessionIDToOnError(t *testing.T) {
	gotSessionID := make(chan string, 1)
	gotContext := make(chan string, 1)
	s := New(Config{
		OnError: func(sessionID string, p protocol.ErrorPayload) {
			gotSessionID <- sessionID
			gotContext <- p.Context
		},
	})
	pairedEye := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, ParentProcessId: 20, Directory: "/a", EyeInstanceID: "paired-eye"})
	if !selectTestEye(s, "opencode", 10) {
		t.Fatal("selection failed")
	}
	s.setPairedEye("S1", s.active["opencode"][0])

	go func() {
		_, _ = s.SendToPairedEyeRequest(context.Background(), "S1", "req-err", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", TaskID: "req-err", Type: "test", Content: "hi"})
	}()
	remind := readFrame(t, pairedEye, "send.message")
	if err := pairedEye.WriteJSON(eventEnvelope("opencode", "test-host", protocol.EventError, map[string]any{
		"reason":    "capability.unsupported",
		"message":   "ChatGPT 不支持推送消息到session",
		"context":   "capability send.message is not supported by this host",
		"requestID": remind.ID,
	})); err != nil {
		t.Fatalf("error frame: %v", err)
	}

	select {
	case got := <-gotSessionID:
		if got != "S1" {
			t.Fatalf("OnError sessionID = %q, want %q (the pending request session, NOT the eye-supplied capability context)", got, "S1")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("OnError was not called")
	}
	select {
	case got := <-gotContext:
		if got != "capability send.message is not supported by this host" {
			t.Fatalf("OnError context = %q, want capability description preserved on payload", got)
		}
	case <-time.After(time.Second):
		t.Fatal("context not received")
	}
}

func TestErrorFrameWithoutPendingRequestFallsBackToContext(t *testing.T) {
	// Eye-initiated error frames (not correlated to a Center-initiated
	// request) have no pending entry; OnError should still see the eye's
	// capability description in the context field.
	gotSessionID := make(chan string, 1)
	gotContext := make(chan string, 1)
	s := New(Config{
		OnError: func(sessionID string, p protocol.ErrorPayload) {
			gotSessionID <- sessionID
			gotContext <- p.Context
		},
	})
	eye := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, ParentProcessId: 20, Directory: "/a", EyeInstanceID: "no-pending"})
	if !selectTestEye(s, "opencode", 10) {
		t.Fatal("selection failed")
	}
	if err := eye.WriteJSON(eventEnvelope("opencode", "test-host", protocol.EventError, map[string]any{
		"reason":  "capability.error",
		"message": "boom",
		"context": "capability oc.session.get failed",
	})); err != nil {
		t.Fatalf("error frame: %v", err)
	}
	select {
	case got := <-gotSessionID:
		if got != "" {
			t.Fatalf("OnError sessionID = %q, want empty (no pending request)", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("OnError was not called")
	}
	select {
	case got := <-gotContext:
		if got != "capability oc.session.get failed" {
			t.Fatalf("OnError context = %q", got)
		}
	case <-time.After(time.Second):
		t.Fatal("context not received")
	}
}

func TestBossStopSendsAckAfterCallback(t *testing.T) {
	called := make(chan string, 1)
	s := New(Config{OnBossStop: func(p protocol.BossStopToolPayload) { called <- p.SessionID }})
	pairedEye := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, ParentProcessId: 20, Directory: "/a", EyeInstanceID: "paired-eye"})
	if !selectTestEye(s, "opencode", 10) {
		t.Fatal("selection failed")
	}
	env := eventEnvelope("opencode", "test-host", protocol.EventBossStop, map[string]any{"requestID": "stop-1"})
	env.SessionID = "S1"
	if err := pairedEye.WriteJSON(env); err != nil {
		t.Fatalf("stop: %v", err)
	}
	if got := <-called; got != "S1" {
		t.Fatalf("callback session = %q", got)
	}
	// boss_stop must receive a unified ack (event.type=ack, status=success,
	// detail{taskType:boss_stop, requestID echoed}).
	ack := readEvent(t, pairedEye, "stop ack")
	if ack.Event.Type != protocol.EventAck || ack.Event.Status != protocol.StatusSuccess {
		t.Fatalf("ack = %+v", ack)
	}
	var d protocol.AckDetail
	if err := json.Unmarshal(ack.Event.Detail, &d); err != nil {
		t.Fatalf("decode ack detail: %v", err)
	}
	if d.TaskType != protocol.AckTaskBossStop || d.RequestID != "stop-1" {
		t.Fatalf("ack detail = %+v, want taskType=boss_stop requestID=stop-1", d)
	}
}
