package app

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

func envWith(t testing.TB, eventType string, detail any, sessionID string) protocol.EventEnvelope {
	t.Helper()
	raw, err := json.Marshal(detail)
	if err != nil {
		t.Fatalf("marshal detail: %v", err)
	}
	return protocol.EventEnvelope{
		Time:      time.Now().UnixMilli(),
		Host:      "test-host",
		AgentType: "opencode",
		SessionID: sessionID,
		Event:     protocol.Event{Type: eventType, Detail: raw},
	}
}

func intPtr(v int) *int { return &v }

// TestInboundActivityActionSemanticFrames asserts the known inbound events map
// to their stable semantic activitylog action with a human detail.
func TestInboundActivityActionSemanticFrames(t *testing.T) {
	cases := []struct {
		name string
		env  protocol.EventEnvelope
		want string
	}{
		{
			name: "user text input",
			env:  envWith(t, protocol.EventUserTextInput, protocol.UserTextInputDetail{}, "S1"),
			want: activitylog.ActionSessionActive,
		},
		{
			name: "stop",
			env:  envWith(t, protocol.EventSessionStop, protocol.SessionStopDetail{}, "S1"),
			want: activitylog.ActionSessionStopped,
		},
		{
			name: "command",
			env:  envWith(t, protocol.EventUserCommand, protocol.CommandDetail{Command: "wcg", Args: []string{"run"}}, "S1"),
			want: activitylog.ActionUserInputCommand,
		},
		{
			name: "tool boss quiet",
			env:  envWith(t, protocol.EventBossQuiet, protocol.BossQuietDetail{Minutes: 30}, "S1"),
			want: activitylog.ActionUserInputCommand,
		},
		{
			name: "tool boss_stop",
			env:  envWith(t, protocol.EventBossStop, protocol.BossStopDetail{RequestID: "req-1"}, "S1"),
			want: activitylog.ActionAgentToolCall,
		},
		{
			name: "tool boss_progress",
			env:  envWith(t, protocol.EventBossProgress, protocol.BossProgressDetail{ProgressPercent: intPtr(42), RemainingSeconds: int64Ptr(300)}, "S1"),
			want: activitylog.ActionAgentToolCall,
		},
		{
			name: "tool boss_progress skip",
			env:  envWith(t, protocol.EventBossProgress, protocol.BossProgressDetail{}, "S1"),
			want: activitylog.ActionAgentToolCall,
		},
		{
			name: "tool boss_progress percent only",
			env:  envWith(t, protocol.EventBossProgress, protocol.BossProgressDetail{ProgressPercent: intPtr(42)}, "S1"),
			want: activitylog.ActionAgentToolCall,
		},
		{
			name: "tool boss_progress remaining only",
			env:  envWith(t, protocol.EventBossProgress, protocol.BossProgressDetail{RemainingSeconds: int64Ptr(300)}, "S1"),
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

// TestInboundActivityActionDecisionFramesSkipped asserts events whose receipt
// is already covered by a dedicated decision record are skipped here.
func TestInboundActivityActionDecisionFramesSkipped(t *testing.T) {
	frames := []protocol.EventEnvelope{
		envWith(t, protocol.EventAck, protocol.AckDetail{TaskType: "send.message", RequestID: "req-1"}, "S1"),
		envWith(t, protocol.EventError, protocol.ErrorDetail{Reason: "x"}, "S1"),
	}
	for _, env := range frames {
		action, _ := inboundActivityAction(env)
		if action != "" {
			t.Errorf("%s: action = %q, want empty (covered by decision record)", env.Event.Type, action)
		}
	}
}

// TestInboundActivityActionUnknownFrameFallsBack asserts an unmapped inbound
// event still produces an entry carrying the raw event type.
func TestInboundActivityActionUnknownFrameFallsBack(t *testing.T) {
	action, detail := inboundActivityAction(envWith(t, "oc.session", struct {
		SessionID string `json:"sessionID"`
	}{SessionID: "S1"}, "S1"))
	if action != activitylog.ActionFrameReceived {
		t.Fatalf("action = %q, want %q", action, activitylog.ActionFrameReceived)
	}
	if detail == "" {
		t.Fatal("detail must carry the raw frame type")
	}
}

// TestInboundActivityRecordSkipsSidelessAndLogsSessioned asserts the record
// helper drops events without a sessionID (heartbeat) and records sessioned
// ones into the activity log.
func TestInboundActivityRecordSkipsSidelessAndLogsSessioned(t *testing.T) {
	log := NewEventLog()
	sh := sheet.New(5, nil)
	sh.UpsertActiveFor("opencode", "S1", nil, 1700000000)

	inboundActivityRecord(log, sh, 10, envWith(t, protocol.EventHeartbeat, protocol.HeartbeatDetail{}, ""))
	if got := log.Entries(""); len(got) != 0 {
		t.Fatalf("heartbeat produced %d entries, want 0", len(got))
	}

	inboundActivityRecord(log, sh, 10, envWith(t, protocol.EventUserTextInput, protocol.UserTextInputDetail{}, "S1"))
	entries := log.Entries("S1")
	if len(entries) != 1 || entries[0].Action != activitylog.ActionSessionActive {
		t.Fatalf("entries = %+v, want one ActionSessionActive entry", entries)
	}
}
