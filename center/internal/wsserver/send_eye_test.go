package wsserver

import (
	"context"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// TestResolveSendTargetPrefersRecordedOwnerEye asserts a command goes to the
// connection registered with the session's recorded eyeID, even when another
// eye of the same agent+host carries the legacy pairing record (the eye that
// last observed activity).
func TestResolveSendTargetPrefersRecordedOwnerEye(t *testing.T) {
	// Given — the recorded owner and the legacy pairing target are both
	// connected, selected eyes of the same agent+host process.
	s := New(ownerEyeConfig("owner-eye"))
	wsOwner := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "owner", EyeID: "owner-eye"})
	wsOther := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "other", EyeID: "other-eye"})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}
	stampPairedEye(s, "S1", testConnByInstance(t, s, "other"), "/b")

	// When
	owner := testConnByInstance(t, s, "owner")
	if got := s.resolveSendTarget(context.Background(), "S1"); got != owner {
		t.Fatalf("resolveSendTarget = %p, want the recorded owner eye conn %p", got, owner)
	}
	if err := s.SendToPairedEye("S1", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", Type: "reminder", Content: "hi"}); err != nil {
		t.Fatalf("SendToPairedEye: %v", err)
	}

	// Then — only the recorded owner receives the frame.
	if got := readFrame(t, wsOwner, "recorded owner"); got.Type != protocol.FrameSendMessage {
		t.Fatalf("owner frame type = %q, want send.message", got.Type)
	}
	expectSilence(t, wsOther, "legacy paired eye")
}
