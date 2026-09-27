package nodelogic

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// runRemindNode 以「发送提醒」节点执行一次：values 为画布配置，返回引擎输出。
func runRemindNode(values map[string]string) map[string]any {
	out, err := runNode(base.NodeContext{
		ID:     "test#SendReminder",
		Name:   "SendReminder",
		Values: values,
		Packet: map[string]any{"sessionID": "s-1"},
	})
	if err != nil {
		panic(err)
	}
	return out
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
		if out["detail"] != "向 s-1 发送提醒：请汇报进度（成功=true）" {
			t.Fatalf("提醒来源=%q 详情 = %v", source, out["detail"])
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
		want := "向 s-1 发送提醒：渲染[" + source + "@s-1]（成功=true）"
		if out["detail"] != want {
			t.Fatalf("提醒来源=%q 详情 = %v, want %q", source, out["detail"], want)
		}
	}
}

// Test发送提醒NoRuntimeStub 在未装配 runtime 的上下文（面板预览）退回 stub：
// 成功=true、详情带手填文案，不 panic。
func Test发送提醒NoRuntimeStub(t *testing.T) {
	base.SetRuntime(nil)
	defer base.SetRuntime(nil)
	out := runRemindNode(map[string]string{"remindSource": "supervisor", "remindText": "hello"})
	if out["success"] != true || out["detail"] != "向 s-1 发送提醒：hello" {
		t.Fatalf("stub out = %+v", out)
	}
}
