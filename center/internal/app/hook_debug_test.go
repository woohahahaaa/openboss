package app

import (
	"encoding/json"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/debuglog"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

func TestHookDebugType_mapsUnifiedEvents(t *testing.T) {
	cases := []struct {
		event string
		want  string
		ok    bool
	}{
		{protocol.EventUserTextInput, debuglog.TypeUserTextInput, true},
		{protocol.EventAgentTextOutput, debuglog.TypeAgentTextOutput, true},
		{protocol.EventAgentToolCall, debuglog.TypeAgentToolCall, true},
		{protocol.EventSessionStop, debuglog.TypeSessionStop, true},
		{protocol.EventSessionIdle, debuglog.TypeSessionIdle, true},
		{protocol.EventSessionAbort, debuglog.TypeSessionAbort, true},
		{protocol.EventSessionDeleted, debuglog.TypeSessionDeleted, true},
		{protocol.EventError, debuglog.TypeError, true},
		{protocol.EventHeartbeat, "", false},
	}
	for _, c := range cases {
		got, ok := hookDebugType(c.event)
		if ok != c.ok || got != c.want {
			t.Fatalf("hookDebugType(%q) = (%q, %v); want (%q, %v)", c.event, got, ok, c.want, c.ok)
		}
	}
}

func TestHookDebugDetail_formats(t *testing.T) {
	var detail protocol.Detail
	if err := json.Unmarshal([]byte(`{"reason":"capability.unsupported","message":"chatgpt: no channel"}`), &detail); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		event    string
		toolName string
		want     string
	}{
		{protocol.EventUserTextInput, "", "用户输入文字"},
		{protocol.EventAgentTextOutput, "", "Agent 输出文字"},
		{protocol.EventAgentToolCall, "bash", "调用工具 bash"},
		{protocol.EventAgentToolCall, "", "Agent 调用工具"},
		{protocol.EventError, "", "capability.unsupported：chatgpt: no channel"},
		{protocol.EventSessionDeleted, "", "会话已删除"},
	}
	for _, c := range cases {
		if got := hookDebugDetail(c.event, detail, c.toolName); got != c.want {
			t.Fatalf("hookDebugDetail(%q, %q) = %q; want %q", c.event, c.toolName, got, c.want)
		}
	}
}
