package wsserver

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// TestSupersededEyeConnectionIsDropped pins the superseded-connection rule:
// when a process re-registers with the same EyeID, the older connection stays
// open and registered (no reconnect ping-pong) but its inbound business frames
// are dropped with reason superseded_eye — only the newest connection writes.
// Both halves are observed through OnActive.
func TestSupersededEyeConnectionIsDropped(t *testing.T) {
	active := make(chan string, 4)
	s := New(Config{OnActive: func(p protocol.ActivePayload, _ string, _ protocol.HostID) {
		active <- p.SessionID
	}})
	older := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeID: "stable", EyeInstanceID: "old"})
	newer := addTestEye(s, protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 10, EyeID: "stable", EyeInstanceID: "new"})

	// When — a session frame arrives from the older connection.
	s.dispatch(older, activeFrame("S1"))

	// Then — it is dropped: no business handling, no OnActive.
	select {
	case got := <-active:
		t.Fatalf("superseded connection delivered OnActive(%s)", got)
	default:
	}

	// When — the same frame arrives from the newer connection.
	s.dispatch(newer, activeFrame("S1"))

	// Then — it is delivered.
	select {
	case got := <-active:
		if got != "S1" {
			t.Fatalf("OnActive session = %q, want S1", got)
		}
	default:
		t.Fatal("newest connection's frame was not delivered")
	}

	// The gate itself reports superseded_eye for the older conn, and the
	// routing helper still prefers the newest registration.
	if ok, reason := s.evaluateSelectedConn(older); ok || reason != "superseded_eye" {
		t.Fatalf("older conn gate = (%v, %q), want (false, superseded_eye)", ok, reason)
	}
	if ok, reason := s.evaluateSelectedConn(newer); !ok {
		t.Fatalf("newer conn rejected by gate: %q", reason)
	}
	if got := s.connByEyeID("opencode", "stable"); got != newer {
		t.Fatalf("connByEyeID = %v, want the newest connection", got)
	}
}
