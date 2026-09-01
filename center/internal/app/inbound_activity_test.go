package app

import (
	"encoding/json"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

func envWith(t testing.TB, frameType string, payload any) protocol.Envelope {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	return protocol.Envelope{Type: frameType, Payload: raw}
}

func intPtr(v int) *int { return &v }

// TestInboundActivityActionSemanticFrames asserts the known inbound frames map
// to their stable semantic activitylog action with a human detail.
func TestInboundActivityActionSemanticFrames(t *testing.T) {
	cases := []struct {
		name string
		env  protocol.Envelope
		want string
	}{
		{
			name: "active user",
			env:  envWith(t, protocol.FrameEventActive, protocol.ActivePayload{SessionID: "S1", User: true}),
			want: activitylog.ActionSessionActive,
		},
		{
			name: "stop",
			env:  envWith(t, protocol.FrameEventStop, protocol.StopPayload{SessionID: "S1"}),
			want: activitylog.ActionSessionStopped,
		},
		{
			name: "command",
			env:  envWith(t, protocol.FrameEventCommand, protocol.CommandPayload{SessionID: "S1", Command: "wcg", Args: "run"}),
			want: activitylog.ActionUserInputCommand,
		},
		{
			name: "session info",
			env:  envWith(t, protocol.FrameEventSessionInfo, protocol.SessionInfoPayload{SessionID: "S1", Title: "Hmm"}),
			want: activitylog.ActionSessionInfo,
		},
		{
			name: "tool boss",
			env:  envWith(t, protocol.FrameToolBoss, protocol.BossToolPayload{SessionID: "S1", Minutes: 30}),
			want: activitylog.ActionUserInputCommand,
		},
		{
			name: "tool boss_stop",
			env:  envWith(t, protocol.FrameToolBossStop, protocol.BossStopToolPayload{SessionID: "S1"}),
			want: activitylog.ActionAgentToolCall,
		},
		{
			name: "tool boss_progress",
			env:  envWith(t, protocol.FrameToolBossProgress, protocol.BossProgressToolPayload{SessionID: "S1", ProgressPercent: intPtr(42), RemainingSeconds: int64Ptr(300)}),
			want: activitylog.ActionAgentToolCall,
		},
		{
			name: "tool boss_progress skip",
			env:  envWith(t, protocol.FrameToolBossProgress, protocol.BossProgressToolPayload{SessionID: "S1"}),
			want: activitylog.ActionAgentToolCall,
		},
		{
			name: "tool boss_progress percent only",
			env:  envWith(t, protocol.FrameToolBossProgress, protocol.BossProgressToolPayload{SessionID: "S1", ProgressPercent: intPtr(42)}),
			want: activitylog.ActionAgentToolCall,
		},
		{
			name: "tool boss_progress remaining only",
			env:  envWith(t, protocol.FrameToolBossProgress, protocol.BossProgressToolPayload{SessionID: "S1", RemainingSeconds: int64Ptr(300)}),
			want: activitylog.ActionAgentToolCall,
		},
	}
	for _, tc := range cases {
		action, detail := inboundActivityAction(tc.env)
		if action != tc.want {
			t.Errorf("%s: action = %q, want %q (detail=%q)", tc.name, action, tc.want, detail)
		}
		if detail == "" {
			t.Errorf("%s: detail must not be empty", tc.name)
		}
	}
}

// TestInboundActivityActionDecisionFramesSkipped asserts frames whose receipt
// is already covered by a dedicated decision record are skipped here.
func TestInboundActivityActionDecisionFramesSkipped(t *testing.T) {
	frames := []protocol.Envelope{
		envWith(t, protocol.FrameSendMessageAck, protocol.SendMessageAckPayload{SessionID: "S1"}),
		envWith(t, protocol.FrameAbortAck, protocol.AbortAckPayload{SessionID: "S1"}),
		envWith(t, protocol.FrameError, protocol.ErrorPayload{Context: "S1", Code: "x"}),
	}
	for _, env := range frames {
		action, _ := inboundActivityAction(env)
		if action != "" {
			t.Errorf("%s: action = %q, want empty (covered by decision record)", env.Type, action)
		}
	}
}

// TestInboundActivityActionUnknownFrameFallsBack asserts an unmapped inbound
// frame still produces an entry carrying the raw frame type.
func TestInboundActivityActionUnknownFrameFallsBack(t *testing.T) {
	action, detail := inboundActivityAction(envWith(t, "oc.session", struct {
		SessionID string `json:"sessionID"`
	}{SessionID: "S1"}))
	if action != activitylog.ActionFrameReceived {
		t.Fatalf("action = %q, want %q", action, activitylog.ActionFrameReceived)
	}
	if detail == "" {
		t.Fatal("detail must carry the raw frame type")
	}
}

// TestInboundActivityRecordSkipsSidelessAndLogsSessioned asserts the record
// helper drops frames without a sessionID (heartbeat) and records sessioned
// ones into the activity log.
func TestInboundActivityRecordSkipsSidelessAndLogsSessioned(t *testing.T) {
	log := NewEventLog()
	sh := sheet.New(5, nil)
	sh.UpsertActiveFor("opencode", "S1", nil, 1700000000)

	inboundActivityRecord(log, sh, 10, envWith(t, protocol.FrameHeartbeat, struct{}{}))
	if got := log.Entries(""); len(got) != 0 {
		t.Fatalf("heartbeat produced %d entries, want 0", len(got))
	}

	inboundActivityRecord(log, sh, 10, envWith(t, protocol.FrameEventActive, protocol.ActivePayload{SessionID: "S1", User: true}))
	entries := log.Entries("S1")
	if len(entries) != 1 || entries[0].Action != activitylog.ActionSessionActive {
		t.Fatalf("entries = %+v, want one session_active entry", entries)
	}
}
