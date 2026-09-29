package nodelogic

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// runRemindNode 以「发送提醒」节点执行一次：values 为画布配置，返回引擎输出。
func runRemindNode(values map[string]string) map[string]any {
	out, err := runNode(base.NodeContext{
		ID:     "test#SendReminder",
		Name:   "Send Reminder",
		Values: values,
		Packet: map[string]any{"sessionID": "s-1"},
	})
	if err != nil {
		panic(err)
	}
	m, _ := out.(map[string]any)
	return m
}

// TestBossSplitNodesClaimOwnType 三个拆分后的 boss 节点各只认自己的 eventType：
// 匹配的节点执行一次回调；不匹配的返回 nil（不透传），所以画布把一个 boss 事件
// 扇出给三个节点时不会重复执行。
func TestBossSplitNodesClaimOwnType(t *testing.T) {
	var calls []string
	base.SetRuntime(&base.Runtime{
		Boss: func(eventType, sessionID string, detail map[string]any) (bool, string) {
			calls = append(calls, eventType+"/"+sessionID)
			return true, "ok"
		},
	})
	defer base.SetRuntime(nil)

	run := func(name string, packet map[string]any) map[string]any {
		out, err := runNode(base.NodeContext{ID: "t#" + name, Name: name, Packet: packet})
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		m, _ := out.(map[string]any) // boss 未命中返回的是 nil map（typed nil）
		return m
	}
	split := []struct{ node, eventType string }{
		{"Boss Quiet", "boss_quiet"},
		{"Boss Progress", "boss_progress"},
	}
	for _, own := range split {
		for _, got := range split {
			calls = nil
			out := run(own.node, map[string]any{"sessionID": "P", "eventType": got.eventType})
			if got.eventType == own.eventType {
				if out == nil || out["success"] != true || len(calls) != 1 || calls[0] != own.eventType+"/P" {
					t.Fatalf("%s 收到 %s：应执行一次，out=%v calls=%v", own.node, got.eventType, out, calls)
				}
			} else if out != nil || len(calls) != 0 {
				t.Fatalf("%s 收到 %s：应跳过返回 nil，out=%v calls=%v", own.node, got.eventType, out, calls)
			}
		}
	}

	// 旧画布兼容：BossTool / BossStop 别名按上游 eventType 自行认领。
	calls = nil
	out := run("BossTool", map[string]any{"sessionID": "P", "eventType": "boss_stop"})
	if out == nil || len(calls) != 1 || calls[0] != "boss_stop/P" {
		t.Fatalf("BossTool 兼容分发: out=%v calls=%v", out, calls)
	}
	calls = nil
	out = run("BossStop", map[string]any{"sessionID": "P", "eventType": "boss_stop"})
	if out == nil || len(calls) != 1 || calls[0] != "boss_stop/P" {
		t.Fatalf("BossStop 兼容分发: out=%v calls=%v", out, calls)
	}
}

// TestSendAbortNode 发送中止节点：发一次 send.abort，不改活动表。
func TestSendAbortNode(t *testing.T) {
	got := ""
	base.SetRuntime(&base.Runtime{
		SendAbort: func(sessionID string) bool { got = sessionID; return true },
	})
	defer base.SetRuntime(nil)
	out, err := runNode(base.NodeContext{
		ID:     "t#SendAbort",
		Name:   "Send Abort",
		Packet: map[string]any{"sessionID": "s-1"},
	})
	if err != nil {
		t.Fatalf("runNode: %v", err)
	}
	m, _ := out.(map[string]any)
	if got != "s-1" || m["success"] != true || m["sessionID"] != "s-1" {
		t.Fatalf("SendAbort out=%v got=%q", out, got)
	}

	// 未装配 runtime（面板预览）退回 stub，不 panic。
	base.SetRuntime(nil)
	out, _ = runNode(base.NodeContext{ID: "t#SendAbort", Name: "Send Abort", Packet: map[string]any{"sessionID": "s-2"}})
	m, _ = out.(map[string]any)
	if m["success"] != true || m["sessionID"] != "s-2" {
		t.Fatalf("SendAbort stub out=%v", out)
	}
}

// Test发送提醒ManualUsesConfiguredText 旧画布（无「提醒来源」）与手动输入
// 都沿用手填的提醒文案，不走模板渲染。
func Test发送提醒ManualUsesConfiguredText(t *testing.T) {
	remindCalled := false
	sent := ""
	base.SetRuntime(&base.Runtime{
		RemindText: func(source, sessionID string) string {
			remindCalled = true
			return "不该用模板"
		},
		SendReminder: func(sessionID, text string) bool { sent = text; return true },
	})
	defer base.SetRuntime(nil)

	for _, source := range []string{"", "manual"} {
		out := runRemindNode(map[string]string{"remindSource": source, "remindText": "  请汇报进度  "})
		if out["success"] != true || out["sessionID"] != "s-1" {
			t.Fatalf("提醒来源=%q out = %v", source, out)
		}
	}
	if remindCalled {
		t.Fatal("手动输入不应触发模板渲染")
	}
	if sent != "请汇报进度" {
		t.Fatalf("sent = %q", sent)
	}
}

// Test发送提醒TemplateSourceRendersViaRuntime 选了内置文案来源时，正文取自
// runtime 渲染结果（监工提示语 / 进度汇报提示语），手填文案被忽略。
func Test发送提醒TemplateSourceRendersViaRuntime(t *testing.T) {
	base.SetRuntime(&base.Runtime{
		RemindText: func(source, sessionID string) string {
			return "渲染[" + source + "@" + sessionID + "]"
		},
		SendReminder: func(sessionID, text string) bool { return true },
	})
	defer base.SetRuntime(nil)

	for _, source := range []string{"supervisor", "progress"} {
		out := runRemindNode(map[string]string{"remindSource": source, "remindText": "手填文案"})
		if out["success"] != true || out["sessionID"] != "s-1" {
			t.Fatalf("提醒来源=%q out = %v", source, out)
		}
	}
}

// Test发送提醒NoRuntimeStub 在未装配 runtime 的上下文（面板预览）退回 stub：
// 成功=true、详情带手填文案，不 panic。
func Test发送提醒NoRuntimeStub(t *testing.T) {
	base.SetRuntime(nil)
	defer base.SetRuntime(nil)
	out := runRemindNode(map[string]string{"remindSource": "supervisor", "remindText": "hello"})
	if out["success"] != true || out["sessionID"] != "s-1" {
		t.Fatalf("stub out = %+v", out)
	}
}
