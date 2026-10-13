package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// Owner-identity ingest: the Session Sheet's eyeID column is written by an
// ACCEPTED observation and always carries the connection's REGISTERED identity
// (a frame-level claim never overrides what the eye registered with), and hook
// source claims resolve to the same identity through MatchSessionSource.

// TestObservedFrameStampsRegisteredEyeIDNotFrameClaim pins that a frame's own
// eyeID field cannot impersonate another eye: the stamp uses the connection's
// registered eyeID.
func TestObservedFrameStampsRegisteredEyeIDNotFrameClaim(t *testing.T) {
	// Given — a registered eye whose frames claim someone else's identity.
	stamps := make(chan [2]string, 4)
	s := New(Config{OnSessionEye: func(sessionID, eyeID string) {
		stamps <- [2]string{sessionID, eyeID}
	}})
	ws := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "e1", EyeID: "registered-eye"})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}

	// When — an accepted observation carries a different eyeID in the envelope.
	hol := eventEnvelope("opencode", testStampedHost, protocol.EventUserTextInput, protocol.UserTextInputDetail{Directory: "/a"})
	hol.SessionID = "S1"
	hol.EyeID = "someone-else"
	if err := ws.WriteJSON(hol); err != nil {
		t.Fatalf("write frame: %v", err)
	}

	// Then — the registered identity is stamped, never the claim.
	select {
	case got := <-stamps:
		if got != [2]string{"S1", "registered-eye"} {
			t.Fatalf("OnSessionEye = (%q,%q), want (S1,registered-eye)", got[0], got[1])
		}
	case <-time.After(2 * time.Second):
		t.Fatal("OnSessionEye not called for an accepted observation")
	}
}

// TestLatestObservationTakesOverAndStamps pins the latest-reporter rule: a
// later report of the same session from another eye rebinds the session and
// rewrites its owner column with that connection's registered identity; the
// frame's own eyeID claim still never overrides the registration.
func TestLatestObservationTakesOverAndStamps(t *testing.T) {
	// Given — two registered eyes of one agent+host group.
	stamps := make(chan [2]string, 8)
	s := New(Config{OnSessionEye: func(sessionID, eyeID string) {
		stamps <- [2]string{sessionID, eyeID}
	}})
	wsOwner := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "owner", EyeID: "owner-eye"})
	wsOther := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "other", EyeID: "other-eye"})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}

	// When — the owner observes S1 first and then the other eye reports the
	// same session.
	writeEvent(t, wsOwner, protocol.EventAgentTextOutput, "S1", protocol.ActiveTextDetail{})
	select {
	case got := <-stamps:
		if got != [2]string{"S1", "owner-eye"} {
			t.Fatalf("first stamp = (%q,%q), want (S1,owner-eye)", got[0], got[1])
		}
	case <-time.After(2 * time.Second):
		t.Fatal("owner observation was not stamped")
	}
	writeEvent(t, wsOther, protocol.EventAgentTextOutput, "S1", protocol.ActiveTextDetail{})

	// Then — the latest reporter took the session over and restamped it.
	select {
	case got := <-stamps:
		if got != [2]string{"S1", "other-eye"} {
			t.Fatalf("takeover stamp = (%q,%q), want (S1,other-eye)", got[0], got[1])
		}
	case <-time.After(2 * time.Second):
		t.Fatal("latest reporter did not stamp the session")
	}
	if got := connEyeID(s.getPairedEye("S1")); got != "other-eye" {
		t.Fatalf("paired eye = %q, want other-eye", got)
	}
}

// TestMatchSessionSourceResolvesRegisteredEye pins the hook side: a complete
// claim resolves to the registered eye's identity, and claims that do not
// describe a live registration resolve to nothing.
func TestMatchSessionSourceResolvesRegisteredEye(t *testing.T) {
	// Given — a hook-attributed host whose eye pinned the NOT_PAIRABLE identity.
	s := New(Config{})
	mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "chatgpt", HostID: "host-1", EyeProcessId: 10, ParentProcessId: 20, Directory: "/codex", EyeInstanceID: "cg-eye", EyeID: "host-1_-1_-1", EyeStartedAtMs: -1})
	claim := func() protocol.HookSource {
		return protocol.HookSource{HostID: "host-1", EyeID: "host-1_-1_-1"}
	}

	tests := []struct {
		name string
		src  protocol.HookSource
		want string
	}{
		{name: "matching claim", src: claim(), want: "host-1_-1_-1"},
		{name: "unknown eye id", src: protocol.HookSource{HostID: "host-1", EyeID: "host-1_55_66"}, want: ""},
		{name: "incomplete claim", src: protocol.HookSource{HostID: "host-1"}, want: ""},
		{name: "unknown host", src: protocol.HookSource{HostID: "host-9", EyeID: "host-1_-1_-1"}, want: ""},
		{name: "wrong agent pid", src: protocol.HookSource{HostID: "host-1", EyeID: "host-1_-1_-1", AgentPID: 77}, want: ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, ok := s.MatchSessionSource("chatgpt", tt.src)
			if tt.want == "" {
				if ok {
					t.Fatalf("MatchSessionSource = %q,true; want no match", got)
				}
				return
			}
			if !ok || got != tt.want {
				t.Fatalf("MatchSessionSource = %q,%v; want %q,true", got, ok, tt.want)
			}
		})
	}
}

// TestConnByEyeIDPrefersNewestRegistration pins the superseded-connection rule:
// a process that re-registered with the same eyeID leaves the older connection
// behind, and only the newest one may serve requests.
func TestConnByEyeIDPrefersNewestRegistration(t *testing.T) {
	// Given — the same eyeID registered twice (a plugin reload).
	s := New(Config{})
	payload := func(instance string) protocol.RegisterPayload {
		return protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: instance, EyeID: "same-eye"}
	}
	mustRegisterEye(t, s, payload("old"))
	mustRegisterEye(t, s, payload("new"))

	// When
	got := s.connByEyeID("opencode", "same-eye")

	// Then — the newest registration wins.
	if got == nil {
		t.Fatal("connByEyeID found no connection")
	}
	if got.register == nil || got.register.EyeInstanceID != "new" {
		t.Fatalf("connByEyeID returned eyeInstanceID %v, want the newest (new)", got.register)
	}
}
