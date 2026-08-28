package wsserver

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/woohahahaaa/wogo/central/internal/debuglog"
	"github.com/woohahahaaa/wogo/central/internal/pluginpolicy"
	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

// testPolicy returns a sealed policy requiring name "EYE" at version >= 1.0.0.
func testPolicy(t *testing.T) *pluginpolicy.Policy {
	t.Helper()
	min, ok := pluginpolicy.ParseVersion("1.0.0")
	if !ok {
		t.Fatal("test policy version failed to parse")
	}
	return &pluginpolicy.Policy{Name: "EYE", MinCompatible: min}
}

// expectRejectedRegister sends reg and asserts the reply is an error frame of
// the given code whose message contains wantSub, the socket is then closed,
// and OnRegister never fired.
func expectRejectedRegister(t *testing.T, s *Server, ws *websocket.Conn, reg protocol.RegisterPayload, code, wantSub string) {
	t.Helper()
	env := sendRegister(t, ws, reg)
	if env.Type != protocol.FrameError {
		t.Fatalf("frame type = %q, want error", env.Type)
	}
	var p protocol.ErrorPayload
	if err := json.Unmarshal(env.Payload, &p); err != nil {
		t.Fatal(err)
	}
	if p.Code != code {
		t.Fatalf("error code = %q, want %q", p.Code, code)
	}
	if !strings.Contains(p.Message, wantSub) {
		t.Fatalf("error message = %q, want it to contain %q", p.Message, wantSub)
	}
	_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := ws.ReadMessage(); err == nil {
		t.Fatal("expected connection to be closed after rejection")
	}
}

// TestRegisterPolicy_rejectsNameMismatch pins the identity half of the gate:
// a register whose name differs from the sealed policy name is refused with
// identity.mismatch and the connection is closed — it never becomes active
// and never fires OnRegister.
func TestRegisterPolicy_rejectsNameMismatch(t *testing.T) {
	// Given: a server with a sealed policy and a register claiming a foreign name.
	registered := 0
	s := New(Config{Policy: testPolicy(t), OnRegister: func(protocol.RegisterPayload) { registered++ }})
	ws := dialEye(t, s)
	reg := protocol.RegisterPayload{Agent: "opencode", Name: "Other", Version: "2.0.0", EyeProcessId: 100, Directory: "/a", EyeInstanceID: "b1"}

	// When: the foreign-named plugin registers.
	expectRejectedRegister(t, s, ws, reg, "identity.mismatch", "plugin name mismatch: got Other want EYE")

	// Then: OnRegister never fired and nothing is active.
	if registered != 0 {
		t.Fatalf("OnRegister fired %d times, want 0", registered)
	}
	if s.IsConnected() || len(s.Eyes()) != 0 {
		t.Fatalf("server tracks the rejected connection: connected=%v eyes=%v", s.IsConnected(), s.Eyes())
	}
}

// TestRegisterPolicy_rejectsVersionBelowMin pins the version half of the gate:
// a correctly named plugin whose version is below minCompatible is refused
// with version.incompatible.
func TestRegisterPolicy_rejectsVersionBelowMin(t *testing.T) {
	// Given: policy requires >= 1.0.0, plugin claims 0.9.9.
	s := New(Config{Policy: testPolicy(t)})
	ws := dialEye(t, s)
	reg := protocol.RegisterPayload{Agent: "opencode", Name: "EYE", Version: "0.9.9", EyeProcessId: 100, Directory: "/a", EyeInstanceID: "b1"}

	// When: the too-old plugin registers.
	expectRejectedRegister(t, s, ws, reg, "version.incompatible", "plugin version 0.9.9 below minCompatible 1.0.0")

	// Then: nothing is active.
	if s.IsConnected() || len(s.Eyes()) != 0 {
		t.Fatalf("server tracks the rejected connection: connected=%v eyes=%v", s.IsConnected(), s.Eyes())
	}
}

// TestRegisterPolicy_rejectsUnparseableVersion pins that a plugin version
// that is not a valid x.y.z string is refused too: compatibility cannot be
// verified, so the connection is not admitted.
func TestRegisterPolicy_rejectsUnparseableVersion(t *testing.T) {
	// Given: policy enabled, plugin claims a garbage version.
	s := New(Config{Policy: testPolicy(t)})
	ws := dialEye(t, s)
	reg := protocol.RegisterPayload{Agent: "opencode", Name: "EYE", Version: "not-a-version", EyeProcessId: 100, Directory: "/a", EyeInstanceID: "b1"}

	// When: the unverifiable plugin registers.
	expectRejectedRegister(t, s, ws, reg, "version.incompatible", "plugin version not-a-version is not a valid x.y.z version")
}

// TestRegisterPolicy_acceptsCompatible pins the pass path: a correctly named
// plugin at or above minCompatible is welcomed, fires OnRegister, and becomes
// the active eye.
func TestRegisterPolicy_acceptsCompatible(t *testing.T) {
	// Given: policy requires name EYE at >= 1.0.0.
	registered := 0
	var gotName, gotVersion string
	s := New(Config{Policy: testPolicy(t), OnRegister: func(p protocol.RegisterPayload) {
		registered++
		gotName, gotVersion = p.Name, p.Version
	}})
	ws := dialEye(t, s)
	reg := protocol.RegisterPayload{Agent: "opencode", Name: "EYE", Version: "1.0.0", EyeProcessId: 100, Directory: "/a", EyeInstanceID: "b1"}

	// When: the compatible plugin registers (version exactly at the threshold).
	env := sendRegister(t, ws, reg)

	// Then: it is welcomed, registered, and active.
	if env.Type != protocol.FrameWelcome {
		t.Fatalf("frame type = %q, want welcome", env.Type)
	}
	if registered != 1 || gotName != "EYE" || gotVersion != "1.0.0" {
		t.Fatalf("OnRegister fired %d times for %s@%s, want once for EYE@1.0.0", registered, gotName, gotVersion)
	}
	if !s.IsConnected() || len(s.Eyes()) != 1 || s.Eyes()[0] != "opencode" {
		t.Fatalf("eye not active: connected=%v eyes=%v", s.IsConnected(), s.Eyes())
	}
}

// TestRegisterPolicy_disabledWhenPolicyNil pins the backward-compatibility
// contract: with no Policy configured the register flow is unchanged — a
// plugin without name/version still registers.
func TestRegisterPolicy_disabledWhenPolicyNil(t *testing.T) {
	// Given: a server without a policy.
	registered := 0
	s := New(Config{OnRegister: func(protocol.RegisterPayload) { registered++ }})
	ws := dialEye(t, s)
	reg := protocol.RegisterPayload{Agent: "opencode", EyeProcessId: 100, Directory: "/a", EyeInstanceID: "b1"}

	// When: a name-less, version-less plugin registers.
	env := sendRegister(t, ws, reg)

	// Then: registration succeeds exactly as before.
	if env.Type != protocol.FrameWelcome {
		t.Fatalf("frame type = %q, want welcome", env.Type)
	}
	if registered != 1 {
		t.Fatalf("OnRegister fired %d times, want 1", registered)
	}
}

// TestRegisterPolicy_rejectionCapturedInDebugLog pins that a refused register
// is observable in the debug window as a version_gate failure attributed to
// the claiming plugin.
func TestRegisterPolicy_rejectionCapturedInDebugLog(t *testing.T) {
	// Given: policy enabled with debug capture.
	dl := debuglog.New()
	s := New(Config{Policy: testPolicy(t), DebugLog: dl})
	ws := dialEye(t, s)
	reg := protocol.RegisterPayload{Agent: "opencode", Name: "Other", Version: "2.0.0", EyeProcessId: 100, Directory: "/a", EyeInstanceID: "b1"}
	dl.Enable()

	// When: a foreign-named plugin registers and is refused.
	_ = sendRegister(t, ws, reg)

	// Then: a version_gate failure event with the mismatch reason is retained.
	var ev debuglog.DebugEvent
	waitFor(t, func() bool {
		for _, e := range dl.List(20) {
			if e.Kind == debuglog.KindVersionGate {
				ev = e
				return true
			}
		}
		return false
	}, "version_gate capture")
	if ev.Direction != debuglog.DirIn || ev.Result != debuglog.ResultFailure || ev.Event != "identity.mismatch" {
		t.Fatalf("ev = %+v, want in/failure/identity.mismatch", ev)
	}
	if ev.Type != debuglog.TypeVersionGate {
		t.Fatalf("ev.Type = %q, want %q", ev.Type, debuglog.TypeVersionGate)
	}
	if ev.Agent != "opencode" {
		t.Fatalf("ev.Agent = %q, want opencode", ev.Agent)
	}
	if !strings.Contains(ev.Detail, "plugin name mismatch: got Other want EYE") {
		t.Fatalf("ev.Detail = %q, want it to carry the mismatch reason", ev.Detail)
	}
}
