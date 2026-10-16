package wsserver

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// TestAgentSystemInfoReachesOnActiveAsLogOnly：agent_system_info 是统一信封
// 接受的事件类型，以 System=true（不带 User/Tool）交给 OnActive —— 画布与
// 日志用它只记系统信息，绝不当作活动（不刷静默时钟、不复位提醒轮次）。
func TestAgentSystemInfoReachesOnActiveAsLogOnly(t *testing.T) {
	active := make(chan protocol.ActivePayload, 1)
	s := New(Config{OnActive: func(p protocol.ActivePayload, _ string, _ protocol.HostID) { active <- p }})
	ws := mustRegisterEye(t, s, protocol.RegisterPayload{
		Agent:         "opencode",
		EyeProcessId:  101,
		EyeInstanceID: "system-info",
		Directory:     "/system-info",
	})
	if !selectTestEye(s, "opencode", 101) {
		t.Fatal("selection failed")
	}

	if !protocol.AcceptedEventType(protocol.EventAgentSystemInfo) {
		t.Fatal("agent_system_info must be an accepted event type")
	}
	writeEvent(t, ws, protocol.EventAgentSystemInfo, "S1", protocol.AgentSystemInfoDetail{
		Reason:  "provider.internal",
		Message: "no provider",
	})

	select {
	case got := <-active:
		if got.SessionID != "S1" || !got.System || got.User || got.Tool {
			t.Fatalf("payload = %+v, want S1 with System-only", got)
		}
		if got.Reason != "provider.internal" || got.Message != "no provider" {
			t.Fatalf("reason/message = %q/%q, want the detail carried through", got.Reason, got.Message)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("OnActive not called for agent_system_info")
	}
}
