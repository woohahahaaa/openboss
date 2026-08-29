package debuglog

import (
	"fmt"
	"strings"
	"testing"
)

// TestSanitize_redactsCredentialsAndTokens pins the Debug.md §8 privacy
// boundary: token/cookie/authorization/secret patterns and bare Bearer/JWT
// values are replaced with REDACTED and can never survive into the log.
func TestSanitize_redactsCredentialsAndTokens(t *testing.T) {
	cases := []struct{ in, secret string }{
		{"Authorization: Bearer sk-abc123def456", "sk-abc123def456"},
		{"authorization=Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig"},
		{"Cookie: session=abc123; other=1", "session=abc123"},
		{"token=secret-token-value", "secret-token-value"},
		{`api_key = "my-api-key-123"`, "my-api-key-123"},
		{"client_secret: shh-dont-tell", "shh-dont-tell"},
		{"password= hunter2", "hunter2"},
		{"Bearer sk-abcdef", "sk-abcdef"},
		{"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature"},
	}
	for _, c := range cases {
		out := Sanitize(c.in)
		if strings.Contains(out, c.secret) {
			t.Errorf("Sanitize(%q) = %q, secret %q leaked", c.in, out, c.secret)
		}
		if !strings.Contains(out, "REDACTED") {
			t.Errorf("Sanitize(%q) = %q, want REDACTED", c.in, out)
		}
	}
}

// TestSanitize_redactsBeforeTruncation pins the ordering guarantee: a secret
// straddling the truncation boundary is redacted first, so cutting the string
// can never expose it.
func TestSanitize_redactsBeforeTruncation(t *testing.T) {
	secret := "token=THE-SECRET-VALUE"
	in := secret + strings.Repeat("x", MaxDetailLen*2)
	out := Sanitize(in)
	if strings.Contains(out, "THE-SECRET-VALUE") {
		t.Fatalf("secret leaked across truncation boundary: %q", out)
	}
	if !strings.Contains(out, "REDACTED") {
		t.Fatalf("expected REDACTED in %q", out)
	}
}

// TestSanitize_capsOversizedInputBeforeRedaction pins the bounded-cost rule:
// an oversized payload is cut before any regex work, so a secret hidden past
// the input cap is dropped rather than processed.
func TestSanitize_capsOversizedInputBeforeRedaction(t *testing.T) {
	secret := "Authorization: Bearer tail-secret-xyz"
	in := strings.Repeat("a", redactInputCap) + secret
	out := Sanitize(in)
	if strings.Contains(out, "tail-secret-xyz") {
		t.Fatalf("secret beyond input cap leaked: %q", out)
	}
	if !strings.HasSuffix(out, "…") {
		t.Fatalf("expected truncation ellipsis in %q", out)
	}
}

// TestSanitize_truncatesDetailToMaxDetailLen pins the bounded-detail rule.
func TestSanitize_truncatesDetailToMaxDetailLen(t *testing.T) {
	out := Sanitize(strings.Repeat("a", MaxDetailLen+100))
	if runes := len([]rune(out)); runes > MaxDetailLen+1 {
		t.Fatalf("detail length %d exceeds bound", runes)
	}
	if !strings.HasSuffix(out, "…") {
		t.Fatalf("truncation ellipsis missing: %q", out)
	}
}

// TestEnableDisable_captureSemantics pins the opt-in contract: a fresh log is
// disabled, disabled appends are dropped, enabling turns retention on, and
// disabling stops it while keeping already-retained events readable.
func TestEnableDisable_captureSemantics(t *testing.T) {
	l := New()
	if l.Enabled() {
		t.Fatal("new log must start disabled")
	}
	l.Append(DebugEvent{Event: "dropped"})
	if got := len(l.List(0)); got != 0 {
		t.Fatalf("disabled append retained %d events", got)
	}
	l.Enable()
	l.Append(DebugEvent{Event: "kept"})
	l.Disable()
	l.Append(DebugEvent{Event: "dropped-again"})
	if l.Enabled() {
		t.Fatal("Disable must turn capture off")
	}
	events := l.List(0)
	if len(events) != 1 || events[0].Event != "kept" {
		t.Fatalf("events = %+v, want [kept]", events)
	}
}

// TestAppend_ringBufferBounded pins the MaxEvents cap: beyond it the oldest
// events are dropped first and the newest survive.
func TestAppend_ringBufferBounded(t *testing.T) {
	l := New()
	l.Enable()
	n := MaxEvents + 250
	for i := 0; i < n; i++ {
		l.Append(DebugEvent{Event: fmt.Sprintf("e%d", i)})
	}
	events := l.List(0)
	if len(events) != MaxEvents {
		t.Fatalf("List(0) len = %d, want %d", len(events), MaxEvents)
	}
	if events[0].ID != int64(n) {
		t.Fatalf("newest ID = %d, want %d", events[0].ID, n)
	}
	if events[len(events)-1].ID != int64(n-MaxEvents+1) {
		t.Fatalf("oldest retained ID = %d, want %d", events[len(events)-1].ID, n-MaxEvents+1)
	}
}

// TestList_limitAndOrder pins List's newest-first order and the limit cap.
func TestList_limitAndOrder(t *testing.T) {
	l := New()
	l.Enable()
	for i := 1; i <= 5; i++ {
		l.Append(DebugEvent{Event: fmt.Sprintf("e%d", i)})
	}
	all := l.List(0)
	if len(all) != 5 || all[0].Event != "e5" || all[4].Event != "e1" {
		t.Fatalf("List(0) = %+v, want e5..e1", all)
	}
	limited := l.List(2)
	if len(limited) != 2 || limited[0].Event != "e5" || limited[1].Event != "e4" {
		t.Fatalf("List(2) = %+v, want e5,e4", limited)
	}
}

// TestAppend_sanitizesAtBoundary pins that payload-derived fields are
// truncated and detail redacted even when the caller passes a raw secret.
func TestAppend_sanitizesAtBoundary(t *testing.T) {
	l := New()
	l.Enable()
	l.Append(DebugEvent{
		SessionID: strings.Repeat("s", 500),
		Type:      strings.Repeat("t", 100),
		Detail:    "token=super-secret-raw",
	})
	events := l.List(0)
	if len(events) != 1 {
		t.Fatalf("events = %+v", events)
	}
	if strings.Contains(events[0].Detail, "super-secret-raw") {
		t.Fatalf("raw secret retained: %q", events[0].Detail)
	}
	// truncateRunes keeps max runes plus a trailing ellipsis.
	if runes := len([]rune(events[0].SessionID)); runes > 201 {
		t.Fatalf("sessionID not truncated: %d runes", runes)
	}
	if runes := len([]rune(events[0].Type)); runes > 65 {
		t.Fatalf("type not truncated: %d runes", runes)
	}
}

// TestAppend_retainsType pins that the semantic event type survives the
// capture boundary and round-trips through List.
func TestAppend_retainsType(t *testing.T) {
	l := New()
	l.Enable()
	l.Append(DebugEvent{Type: TypeSessionActiveUser, Event: "event.active"})
	l.Append(DebugEvent{Type: TypeCmdSendMessage, Event: "send.message"})
	l.Append(DebugEvent{})
	events := l.List(0)
	if len(events) != 3 {
		t.Fatalf("events = %+v", events)
	}
	if events[2].Type != TypeSessionActiveUser || events[1].Type != TypeCmdSendMessage || events[0].Type != "" {
		t.Fatalf("types = [%q %q %q], want [session.active.user cmd.send_message \"\"]",
			events[2].Type, events[1].Type, events[0].Type)
	}
}

// TestTypeEnumeration_isClosedAndUnique pins the closed event-type set: every
// constant is non-empty, unique, and dot-namespaced so the web filter options
// stay stable.
func TestTypeEnumeration_isClosedAndUnique(t *testing.T) {
	types := []string{
		TypeSessionActiveUser, TypeSessionActiveTool, TypeSessionStop, TypeSessionAbort,
		TypeSessionIdle, TypeSessionDeleted, TypeSessionCommand, TypeSessionInfo,
		TypeSessionNotice, TypeSessionWaitingDecision, TypeFrameHeartbeat, TypeFrameRegister,
		TypeFrameUnregister, TypeCmdSendMessage, TypeCmdAbort, TypeCmdOCSessionGet,
		TypeResultOk, TypeResultError, TypeResultTimeout, TypeResultNotFound, TypeResultSkipped,
		TypeDebugInfo, TypeVersionGate, TypeToolBoss, TypeToolBossStop, TypeConnOpen, TypeConnClosed,
	}
	seen := make(map[string]bool, len(types))
	for _, tt := range types {
		if tt == "" {
			t.Fatal("empty type constant in the closed set")
		}
		if strings.Count(tt, ".") < 1 && tt != "version_gate" {
			t.Fatalf("type %q is not dot-namespaced", tt)
		}
		if seen[tt] {
			t.Fatalf("duplicate type constant %q", tt)
		}
		seen[tt] = true
	}
}
