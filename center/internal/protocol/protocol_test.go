package protocol

import (
	"encoding/json"
	"testing"
)

// TestEventTypeEnumeration pins all 16 unified EYE → Center event types
// (unified-message-format doc §3).
func TestEventTypeEnumeration(t *testing.T) {
	types := []string{
		EventRegister, EventHeartbeat, EventUnregister,
		EventUserTextInput, EventUserCommand, EventAgentTextOutput, EventAgentToolCall,
		EventSessionIdle, EventSessionAbort, EventSessionDeleted,
		EventBossQuiet, EventBossStop,
		EventBossProgress, EventAck, EventDebug, EventError,
	}
	if len(types) != 16 {
		t.Fatalf("event types = %d, want 16", len(types))
	}
	seen := make(map[string]bool, len(types))
	for _, tt := range types {
		if tt == "" {
			t.Fatal("empty event type constant")
		}
		if seen[tt] {
			t.Fatalf("duplicate event type %q", tt)
		}
		seen[tt] = true
	}
}

// TestEventEnvelope_Decode pins the unified envelope wire shape in §2 of the
// unified-message-format doc: {time, host, agentType, sessionID, sessionName,
// event{type, detail, status}}.
func TestEventEnvelope_Decode(t *testing.T) {
	raw := `{"time":1720000000000,"host":"host-uuid","agentType":"opencode",` +
		`"sessionID":"sess-abc","sessionName":"标题",` +
		`"event":{"type":"agent_tool_call","detail":{"toolName":"boss_stop","directory":"/a"},"status":"success"}}`
	var env EventEnvelope
	if err := json.Unmarshal([]byte(raw), &env); err != nil {
		t.Fatalf("unmarshal event envelope: %v", err)
	}
	if env.Time != 1720000000000 || env.Host != "host-uuid" || env.AgentType != "opencode" ||
		env.SessionID != "sess-abc" || env.SessionName != "标题" {
		t.Fatalf("envelope = %+v", env)
	}
	if env.Event.Type != EventAgentToolCall || env.Event.Status != StatusSuccess {
		t.Fatalf("event = %+v", env.Event)
	}
	var detail ActiveToolDetail
	if err := json.Unmarshal(env.Event.Detail, &detail); err != nil {
		t.Fatalf("unmarshal detail: %v", err)
	}
	if detail.ToolName != "boss_stop" || detail.Directory != "/a" {
		t.Fatalf("detail = %+v", detail)
	}
}

// TestAckDetail_Decode pins the ack detail shape (§3): taskType + requestID
// pair a reply with its originating command; the response data lives in
// session/sessions/status.
func TestAckDetail_Decode(t *testing.T) {
	raw := `{"taskType":"oc.session.get","requestID":"req-1","status":"success","session":{"id":"s1","title":"t"}}`
	var d AckDetail
	if err := json.Unmarshal([]byte(raw), &d); err != nil {
		t.Fatalf("unmarshal ack detail: %v", err)
	}
	if d.TaskType != AckTaskOCSessionGet || d.RequestID != "req-1" {
		t.Fatalf("ack = %+v", d)
	}
	if d.Session == nil || d.Session.ID != "s1" || d.Session.Title != "t" {
		t.Fatalf("ack session = %+v", d.Session)
	}
}

// TestCommandEnvelope_unchanged pins that the Center → Eye command envelope
// {type, id, ts, payload} (old record) is unchanged by the migration.
func TestCommandEnvelope_unchanged(t *testing.T) {
	raw := `{"type":"send.message","id":"task-1","ts":1720000000,"payload":{"sessionID":"S1","content":"hi"}}`
	var env Envelope
	if err := json.Unmarshal([]byte(raw), &env); err != nil {
		t.Fatalf("unmarshal envelope: %v", err)
	}
	if env.Type != FrameSendMessage || env.ID != "task-1" {
		t.Fatalf("envelope = %+v", env)
	}
	var p SendMessagePayload
	if err := json.Unmarshal(env.Payload, &p); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if p.SessionID != "S1" || p.Content != "hi" {
		t.Fatalf("payload = %+v", p)
	}
}
func TestCommandDetailArgsList_acceptsStringAndArray(t *testing.T) {
	var scalar, arr CommandDetail
	if err := json.Unmarshal([]byte(`{"command":"boss","args":"1"}`), &scalar); err != nil {
		t.Fatalf("scalar: %v", err)
	}
	if scalar.Command != "boss" || len(scalar.Args) != 1 || scalar.Args[0] != "1" {
		t.Fatalf("scalar parsed = %+v", scalar.Args)
	}
	if err := json.Unmarshal([]byte(`{"command":"compact","args":["a","b"]}`), &arr); err != nil {
		t.Fatalf("array: %v", err)
	}
	if len(arr.Args) != 2 || arr.Args[0] != "a" || arr.Args[1] != "b" {
		t.Fatalf("array parsed = %+v", arr.Args)
	}
}

// TestDirectParent pins the unified direct-parent resolution: parentSessionID
// (the sheet column name) wins, legacy parentID follows, a legacy ancestor
// chain falls back to its last element.
func TestDirectParent(t *testing.T) {
	cases := []struct {
		name       string
		parentSess string
		parentID   string
		ancestors  []string
		want       string
	}{
		{"unified", "P", "", nil, "P"},
		{"unified wins", "P2", "P", []string{"R", "P"}, "P2"},
		{"legacy parentID", "", "P", []string{"R"}, "P"},
		{"legacy chain last", "", "", []string{"R", "M", "P"}, "P"},
		{"trims", " P ", "", nil, "P"},
		{"none", "", "", []string{"", " "}, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := DirectParent(tc.parentSess, tc.parentID, tc.ancestors); got != tc.want {
				t.Fatalf("DirectParent = %q, want %q", got, tc.want)
			}
		})
	}
}

// TestActiveDetailParsesParentSessionID pins the unified detail field name on
// the wire: parentSessionID decodes into the unified field, the legacy
// parentID/ancestors still parse.
func TestActiveDetailParsesParentSessionID(t *testing.T) {
	var d UserTextInputDetail
	if err := json.Unmarshal([]byte(`{"parentSessionID":"P","parentID":"OLD","ancestors":["R","OLD"]}`), &d); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if d.ParentSessionID != "P" {
		t.Fatalf("ParentSessionID = %q, want P", d.ParentSessionID)
	}
	if d.ParentID != "OLD" || len(d.Ancestors) != 2 {
		t.Fatalf("legacy fields parsed = %q / %v", d.ParentID, d.Ancestors)
	}
	if got := DirectParent(d.ParentSessionID, d.ParentID, d.Ancestors); got != "P" {
		t.Fatalf("DirectParent = %q, want P", got)
	}
}
