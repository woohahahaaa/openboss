// 入口1 状态写入迁移的端到端回归：session_deleted / reminder_sick /
// remind_failed 三个状态事件由入口1 的事件类型分流落到各自写节点，写入值必须
// 与迁移前的 Go 写手一致（MarkDeleted / MarkSick / MarkRemindFailed 已删除，
// 画布分支是唯一写手）：
//
//	session_deleted → deleted  + terminal 类
//	reminder_sick   → sick     + 无类别（classless）+ EndAt + Freezing=5
//	remind_failed   → remind_failed + terminal 类 + EndAt + Freezing=5
//
// 未保存 flow / 画布不可用时只记日志、不写状态（dispatchStateEvent），由 app
// 包的测试钉住；这里验证画布本身写什么。
package topologystore

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

func newStateSheet(t *testing.T) *sheet.Sheet {
	t.Helper()
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{
		Sheet:         sh,
		SendReminder:  func(sid, text string) bool { return true },
		RemindText:    func(source, sid string) string { return source + "@" + sid },
		RemoveSession: func(sid string) { sh.Remove(sid) },
	})
	t.Cleanup(func() { base.SetRuntime(nil) })
	return sh
}

func runStateEvent(t *testing.T, event map[string]any) {
	t.Helper()
	eng, err := base.NewEngine(BuiltinDefaultFlow(), nodelogic.NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine(builtin): %v", err)
	}
	if err := eng.Run(event); err != nil {
		t.Fatalf("Run(%v): %v", event["eventType"], err)
	}
}

// TestBuiltinFlowSessionDeletedWritesDeletedContract：session_deleted 落
// deleted 契约（状态 + terminal 类 + 画布 deleted 颜色），行保留在表上。
func TestBuiltinFlowSessionDeletedWritesDeletedContract(t *testing.T) {
	sh := newStateSheet(t)
	sh.EnsureNodeForHost("opencode", "h1", "S", nil)

	runStateEvent(t, map[string]any{"sessionID": "S", "eventType": "session_deleted"})

	n, ok := sh.Find("S")
	if !ok {
		t.Fatal("deleted row disappeared")
	}
	if n.State != "deleted" || n.StateClass != sheet.StateClassTerminal {
		t.Fatalf("session_deleted 契约 = state:%q class:%q, want %q/%q",
			n.State, n.StateClass, "deleted", sheet.StateClassTerminal)
	}
	if n.StateClassValue() != sheet.StateClassTerminal {
		t.Fatalf("类别读者看到 %q, want %q", n.StateClassValue(), sheet.StateClassTerminal)
	}
	if n.StateColor != "#868686" {
		t.Fatalf("deleted 画布写入值颜色 = %q, want #868686", n.StateColor)
	}
}

// TestBuiltinFlowSessionDeletedMissingRowIsNotCreated：定位不到行时写节点跳过，
// 不新建——与迁移前 MarkDeleted（只在已有行上改写）语义一致。
func TestBuiltinFlowSessionDeletedMissingRowIsNotCreated(t *testing.T) {
	sh := newStateSheet(t)

	runStateEvent(t, map[string]any{"sessionID": "ghost", "eventType": "session_deleted"})

	if sh.Len() != 0 {
		t.Fatalf("session_deleted 不应新建行: %d rows", sh.Len())
	}
}

// TestBuiltinFlowReminderSickWritesSickContract：提醒达上限派发的
// reminder_sick 落 sick 契约——EndAt + Freezing=5、类别清空（病号既非活跃也
// 非终结）；重复派发（重复触发上限/扫表链并发）保持 sick 不变。
func TestBuiltinFlowReminderSickWritesSickContract(t *testing.T) {
	sh := newStateSheet(t)
	n := sh.EnsureNodeForHost("opencode", "h1", "S", nil)
	n.StateClass = sheet.StateClassActive // working 写入值留下的类别，必须被清掉

	runStateEvent(t, map[string]any{"sessionID": "S", "eventType": "reminder_sick"})

	n, ok := sh.Find("S")
	if !ok {
		t.Fatal("sick row disappeared")
	}
	if n.State != "sick" || n.StateClass != "" {
		t.Fatalf("reminder_sick 契约 = state:%q class:%q, want %q with no class",
			n.State, n.StateClass, "sick")
	}
	if n.EndAt <= 0 {
		t.Fatalf("sick EndAt 未盖时间戳：%d", n.EndAt)
	}
	if n.Freezing != 5 {
		t.Fatalf("sick 写入值应携带 Freezing=5：%d", n.Freezing)
	}
	if n.StateColor != "#f07900" {
		t.Fatalf("sick 画布写入值颜色 = %q, want #f07900", n.StateColor)
	}
	if n.IsLiveChild() {
		t.Fatal("sick 行不得算活跃子（类别必须清空）")
	}

	// 重复派发（队列/扫表链都可能再次命中）：病号保持病号。
	firstEnd := n.EndAt
	runStateEvent(t, map[string]any{"sessionID": "S", "eventType": "reminder_sick"})
	n, _ = sh.Find("S")
	if n.State != "sick" || n.StateClass != "" {
		t.Fatalf("重复 reminder_sick 改写了病号：state=%q class=%q", n.State, n.StateClass)
	}
	if n.EndAt < firstEnd {
		t.Fatalf("重复 reminder_sick 倒拨了 EndAt：%d < %d", n.EndAt, firstEnd)
	}
}

// TestBuiltinFlowRemindFailedWritesContract：连续发送失败到阈值派发的
// remind_failed 落终止类契约（EndAt + Freezing=5），像 stopped 一样被扫表清理。
func TestBuiltinFlowRemindFailedWritesContract(t *testing.T) {
	sh := newStateSheet(t)
	n := sh.EnsureNodeForHost("opencode", "h1", "S", nil)
	n.StateClass = sheet.StateClassActive

	runStateEvent(t, map[string]any{"sessionID": "S", "eventType": "remind_failed"})

	n, ok := sh.Find("S")
	if !ok {
		t.Fatal("remind_failed row disappeared")
	}
	if n.State != "remind_failed" || n.StateClass != sheet.StateClassTerminal {
		t.Fatalf("remind_failed 契约 = state:%q class:%q, want %q/%q",
			n.State, n.StateClass, "remind_failed", sheet.StateClassTerminal)
	}
	if n.EndAt <= 0 {
		t.Fatalf("remind_failed EndAt 未盖时间戳：%d", n.EndAt)
	}
	if n.Freezing != 5 {
		t.Fatalf("remind_failed 写入值应携带 Freezing=5：%d", n.Freezing)
	}
	if n.StateColor != "#f07900" {
		t.Fatalf("remind_failed 画布写入值颜色 = %q, want #f07900", n.StateColor)
	}
}
