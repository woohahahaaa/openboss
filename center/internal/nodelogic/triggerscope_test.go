package nodelogic

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// TestTriggerScopeEventWritesThroughRealNodes：Eye Event 触发器容器端到端
// （真实节点分派）：容器内的 Eye Event Info 输出事件包，沿边驱动会话写表。
func TestTriggerScopeEventWritesThroughRealNodes(t *testing.T) {
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	defer base.SetRuntime(nil)
	sh.EnsureNodeForHost("opencode", "h1", "A", nil)

	nodes := []map[string]any{
		{
			"id": "trigger-eye", "type": "foreach", "position": map[string]any{"x": 0, "y": 0},
			"data": map[string]any{
				"title": "Trigger: Eye Event",
				"node": map[string]any{
					"id": "triggerscope.go#TriggerEyeEvent", "name": "Trigger: Eye Event",
					"role": "trigger", "triggerKind": "event",
				},
				"children": []string{"info", "w"},
			},
		},
		fnNode("info", "Eye Event Info", 1, 0, map[string]string{}),
		fnNode("w", "Session Sheet", 2, 0, map[string]string{
			"op": "write", "matchFields": "sessionID", "writeFields": "State", "newValues": "working",
		}),
	}
	edges := []map[string]any{
		{"id": "e1", "source": "info", "target": "w", "sourceHandle": "out", "targetHandle": "in:data"},
	}
	eng, err := base.NewEngine([]byte(flowJSON(nodes, edges)), NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.Run(map[string]any{"eventType": "user_text_input", "sessionID": "A"}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if n, ok := sh.Find("A"); !ok || n.State != "working" {
		t.Fatalf("事件链未执行: state = %q", n.State)
	}
}

// TestTriggerScopeTimerRootsGetEmptyPacket：Timer 触发器容器点火不给下游任何
// 业务字段——根成员收到的是空包（投递即执行信号），而不是任何合成的 JSON。
func TestTriggerScopeTimerRootsGetEmptyPacket(t *testing.T) {
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	defer base.SetRuntime(nil)

	nodes := []map[string]any{
		{
			"id": "trigger-1s", "type": "foreach", "position": map[string]any{"x": 0, "y": 0},
			"data": map[string]any{
				"title": "Trigger: Timer",
				"node": map[string]any{
					"id": "triggerscope.go#TriggerTimer", "name": "Trigger: Timer",
					"role": "trigger", "triggerKind": "timer", "periodParam": "periodSeconds",
				},
				"values":   map[string]any{"periodSeconds": "1"},
				"children": []string{"root"},
			},
		},
		fnNode("root", "Clear Progress", 1, 0, map[string]string{}),
	}
	var gotPacket any = "unset"
	runner := func(ctx base.NodeContext) (any, error) {
		if ctx.ID == "root" {
			gotPacket = ctx.Packet
		}
		return NodeRunner(ctx)
	}
	eng, err := base.NewEngine([]byte(flowJSON(nodes, nil)), runner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if got := eng.Timers(); len(got) != 1 || got[0].PeriodSec != 1 {
		t.Fatalf("Timers() = %+v，want 1s 容器触发器", got)
	}
	if err := eng.RunTimer("trigger-1s", nil); err != nil {
		t.Fatalf("RunTimer: %v", err)
	}
	if gotPacket != nil {
		t.Fatalf("Timer 点火必须给根空包（不产生假数据），got %#v", gotPacket)
	}
}
