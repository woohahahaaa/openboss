package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// TestDispatchStampsOnSessionEyeForSessionScopedFrames pins the dispatch
// stamping hook: an inbound frame carrying both sessionID and eyeID hands the
// pair to Config.OnSessionEye (the Session Sheet records the owner there); a
// frame missing either half never calls it.
func TestDispatchStampsOnSessionEyeForSessionScopedFrames(t *testing.T) {
	// Given — a selected eye connection and a stamp collector.
	stamps := make(chan [2]string, 8)
	s := New(Config{OnSessionEye: func(sessionID, eyeID string) {
		stamps <- [2]string{sessionID, eyeID}
	}})
	ws := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "e1", EyeID: "eye-1"})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}
	write := func(env protocol.EventEnvelope) {
		t.Helper()
		if err := ws.WriteJSON(env); err != nil {
			t.Fatalf("write %s frame: %v", env.Event.Type, err)
		}
	}
	nextStamp := func(want [2]string, what string) {
		t.Helper()
		select {
		case got := <-stamps:
			if got != want {
				t.Fatalf("%s: OnSessionEye = (%q,%q), want (%q,%q)", what, got[0], got[1], want[0], want[1])
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("%s: OnSessionEye not called", what)
		}
	}

	// When — a session-scoped frame carries the reporting eye's identity.
	scoped := eventEnvelope("opencode", testStampedHost, protocol.EventUserTextInput, protocol.UserTextInputDetail{Directory: "/a"})
	scoped.SessionID = "S1"
	scoped.EyeID = "eye-1"
	write(scoped)

	// Then — the pair is stamped.
	nextStamp([2]string{"S1", "eye-1"}, "session-scoped frame carrying eyeID")

	// When — a session-scoped frame arrives without an eyeID, and a
	// connection-scoped frame carries an eyeID without a sessionID.
	noEye := eventEnvelope("opencode", testStampedHost, protocol.EventHeartbeat, protocol.HeartbeatDetail{})
	noEye.SessionID = "S2"
	write(noEye)
	noSession := eventEnvelope("opencode", testStampedHost, protocol.EventHeartbeat, protocol.HeartbeatDetail{})
	noSession.EyeID = "eye-1"
	write(noSession)

	// Then — neither is stamped. The barrier frame below is written after
	// both, and readLoop dispatches frames sequentially, so its stamp proves
	// the two frames in between produced no callback.
	barrier := eventEnvelope("opencode", testStampedHost, protocol.EventUserTextInput, protocol.UserTextInputDetail{Directory: "/a"})
	barrier.SessionID = "S3"
	barrier.EyeID = "eye-1"
	write(barrier)
	nextStamp([2]string{"S3", "eye-1"}, "barrier frame after the unstamped frames")

	select {
	case got := <-stamps:
		t.Fatalf("unexpected OnSessionEye call (%q,%q); only session-scoped frames carrying eyeID are stamped", got[0], got[1])
	default:
	}
}
