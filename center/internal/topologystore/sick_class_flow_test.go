// 画布 sick 写入值 × StateClass 端到端回归：sick 是「无类别」状态（既非 active
// 也非 terminal），提醒与倒计数都靠类别判定活性。写入值省略 StateClass = 不写，
// 会把 working 留下的 active 类别滞留在行上，类别读者于是仍把病号当运行中。
// 画布常量必须显式写 "StateClass": null（解析层 null = 清空该字段）——Go 侧的
// MarkSick 已删除，画布分支是唯一写手。
package topologystore

import (
	"fmt"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// TestBuiltinFlowSickClearsClass：1s 扫表链把达提醒上限的 working 行写成 sick，
// 画布必须清空 StateClass，且类别读者（StateClassValue / IsLiveChild）从此
// 按非活跃处理。
func TestBuiltinFlowSickClearsClass(t *testing.T) {
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{
		Sheet:         sh,
		SendReminder:  func(sid, text string) bool { return true },
		RemindText:    func(source, sid string) string { return source + "@" + sid },
		RemoveSession: func(sid string) { sh.Remove(sid) },
	})
	t.Cleanup(func() { base.SetRuntime(nil) })

	now := time.Now().Unix()
	// 同一初始行：working + active 类别 + 安静达标 + 提醒计数 9（第 10 次到上限）。
	seed := func(id string) {
		sh.EnsureNodeForHost("opencode", "h1", id, nil)
		base.EditSheet(base.SheetOption{
			Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
			WriteField: "State;StateClass;QuietSeconds;LastValidAt;ReminderedCount;LastRemindedAt",
			NewValue:   fmt.Sprintf("working;active;5;%d;9;0", now-100),
			Mode:       "writeThenRead",
		})
	}
	seed("canvas")

	// 画布路径：安静达标 → 发送成功（计数 +1 到 10）→ 达上限 → sick 写入值。
	runSweepOnce(t, BuiltinDefaultFlow())
	canvas, ok := sh.Find("canvas")
	if !ok {
		t.Fatal("canvas row disappeared")
	}
	if canvas.State != "sick" {
		t.Fatalf("扫表链未把达上限的会话写成 sick：state=%q（提醒发送/计数链路断了？）", canvas.State)
	}
	if canvas.StateClass != "" {
		t.Fatalf("画布 sick 写入值必须把 StateClass 清空（常量缺 \"StateClass\":null？），got %q", canvas.StateClass)
	}

	// 提醒队列达上限派发的 reminder_sick 事件走同一条画布写入值（入口1 的
	// reminderSick 路由复用这个写节点/常量），同一初始行也必须落成同样的
	// sick 契约（状态 + 类别清空）。
	seed("event")
	eng, err := base.NewEngine(BuiltinDefaultFlow(), nodelogic.NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine(builtin): %v", err)
	}
	if err := eng.Run(map[string]any{"sessionID": "event", "eventType": "reminder_sick"}); err != nil {
		t.Fatalf("reminder_sick: %v", err)
	}
	eventRow, ok := sh.Find("event")
	if !ok {
		t.Fatal("event row disappeared")
	}
	if eventRow.State != canvas.State || eventRow.StateClass != canvas.StateClass {
		t.Fatalf("提醒上限事件与扫表链不一致：事件 %q/类别 %q，扫表 %q/类别 %q",
			eventRow.State, eventRow.StateClass, canvas.State, canvas.StateClass)
	}

	// 类别读者：canvas-sick 行不再算活跃——quiet 截止过滤读 StateClassValue，
	// 活跃子判定读 IsLiveChild，两者都不能再看到 active/waiting。
	if cls := canvas.StateClassValue(); cls == sheet.StateClassActive || cls == sheet.StateClassWaiting {
		t.Fatalf("canvas-sick 行的类别读者仍看到活跃类别 %q（sick 应无类别）", cls)
	}
	if canvas.IsLiveChild() {
		t.Fatal("canvas-sick 行被 IsLiveChild 当成活跃子会话")
	}
}
