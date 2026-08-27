package protocol

import (
	"encoding/json"
	"testing"
)

// TestDebugInfo_FrameConstant pins the wire frame type defined by EYE/Debug.md
// §4 (and EYE/_source/protocol.ts).
func TestDebugInfo_FrameConstant(t *testing.T) {
	if FrameDebugInfo != "debug.info" {
		t.Fatalf("FrameDebugInfo = %q, want %q", FrameDebugInfo, "debug.info")
	}
}

// TestDebugInfo_Decode pins the DebugInfoPayload wire shape against the TS
// interface in EYE/_source/protocol.ts: source/event/kind plus the optional
// sessionID/requestID/detail/durationMs fields.
func TestDebugInfo_Decode(t *testing.T) {
	raw := `{"type":"debug.info","ts":1720000000,"payload":{` +
		`"source":"manager","event":"capability.ok","kind":"send.prompt",` +
		`"sessionID":"S1","requestID":"req-1","detail":"prompt routed","durationMs":42}}`
	var env Envelope
	if err := json.Unmarshal([]byte(raw), &env); err != nil {
		t.Fatalf("unmarshal envelope: %v", err)
	}
	if env.Type != FrameDebugInfo {
		t.Fatalf("envelope type = %q, want %q", env.Type, FrameDebugInfo)
	}
	var p DebugInfoPayload
	if err := json.Unmarshal(env.Payload, &p); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if p.Source != "manager" || p.Event != "capability.ok" || p.Kind != "send.prompt" ||
		p.SessionID != "S1" || p.RequestID != "req-1" || p.Detail != "prompt routed" || p.DurationMs != 42 {
		t.Fatalf("payload = %+v", p)
	}
}

// TestDebugInfo_DecodePartial pins that the optional fields are omitted when
// absent (the TS interface marks them optional).
func TestDebugInfo_DecodePartial(t *testing.T) {
	raw := `{"type":"debug.info","ts":1720000000,"payload":{"source":"tool:boss","event":"transport.status","kind":"send.abort"}}`
	var env Envelope
	if err := json.Unmarshal([]byte(raw), &env); err != nil {
		t.Fatalf("unmarshal envelope: %v", err)
	}
	var p DebugInfoPayload
	if err := json.Unmarshal(env.Payload, &p); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if p.Source != "tool:boss" || p.Event != "transport.status" || p.Kind != "send.abort" {
		t.Fatalf("payload = %+v", p)
	}
	if p.SessionID != "" || p.RequestID != "" || p.Detail != "" || p.DurationMs != 0 {
		t.Fatalf("optional fields must be zero when absent: %+v", p)
	}
}
