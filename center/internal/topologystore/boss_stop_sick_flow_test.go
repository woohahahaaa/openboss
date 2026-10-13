// boss_stop × sick 端到端回归：sick 会话收到 boss_stop（/boss stop、abort、
// OnBossStop、hook 中止都派发同一个画布事件）必须保持 sick——「病号不得被按
// 正常停止覆盖」的策略由画布判定（boss 停止分支先读行、再判断是否 sick，
// out:sick 直接断头），Go 侧不再按状态名拦截；正常会话照常落 stopped 契约。
// sick 前置行同样由画布自己的 reminder_sick 分支铺（Go 写手已删除）。
package topologystore

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

func TestBuiltinFlowBossStopSickGate(t *testing.T) {
	newStopSheet := func(t *testing.T) *sheet.Sheet {
		t.Helper()
		sh := sheet.New(5, nil)
		base.SetRuntime(&base.Runtime{Sheet: sh, RemoveSession: sh.Remove})
		t.Cleanup(func() { base.SetRuntime(nil) })
		return sh
	}
	runEvent := func(t *testing.T, sh *sheet.Sheet, event map[string]any) {
		t.Helper()
		eng, err := base.NewEngine(BuiltinDefaultFlow(), nodelogic.NodeRunner)
		if err != nil {
			t.Fatalf("NewEngine(builtin): %v", err)
		}
		if err := eng.Run(event); err != nil {
			t.Fatalf("Run(%v): %v", event["eventType"], err)
		}
	}
	runBossStop := func(t *testing.T, sh *sheet.Sheet, id string) {
		t.Helper()
		runEvent(t, sh, map[string]any{
			"sessionID": id, "eventType": "boss_stop",
			"agent": "opencode", "host": "h1",
		})
	}

	t.Run("sick session stays sick", func(t *testing.T) {
		sh := newStopSheet(t)
		sh.EnsureNodeForHost("opencode", "h1", "S", nil)
		// 病号由画布自己的 reminder_sick 分支铺（与提醒队列达上限派发的
		// 事件同一条链）。
		runEvent(t, sh, map[string]any{
			"sessionID": "S", "eventType": "reminder_sick",
			"agent": "opencode", "host": "h1",
		})
		sick, ok := sh.Find("S")
		if !ok || sick.State != "sick" {
			t.Fatalf("fixture: reminder_sick 未落 sick: %+v", sick)
		}
		sickEnd := sick.EndAt

		runBossStop(t, sh, "S")

		n, ok := sh.Find("S")
		if !ok {
			t.Fatal("sick row disappeared")
		}
		if n.State != "sick" {
			t.Fatalf("boss_stop 覆盖了 sick 会话：state=%q, want %q", n.State, "sick")
		}
		if n.EndAt != sickEnd {
			t.Fatalf("sick EndAt 被改写：%d, want %d", n.EndAt, sickEnd)
		}
	})

	t.Run("working session is stopped", func(t *testing.T) {
		sh := newStopSheet(t)
		sh.EnsureNodeForHost("opencode", "h1", "S", nil)

		runBossStop(t, sh, "S")

		n, ok := sh.Find("S")
		if !ok {
			t.Fatal("working row disappeared")
		}
		if n.State != "stopped" || n.StateClass != sheet.StateClassTerminal {
			t.Fatalf("boss_stop 未落 stopped 契约：state=%q class=%q", n.State, n.StateClass)
		}
		if n.EndAt <= 0 {
			t.Fatalf("stOP EndAt 未盖时间戳：%d", n.EndAt)
		}
		if n.Freezing != 5 {
			t.Fatalf("stop 写入值应携带 Freezing=5：%d", n.Freezing)
		}
	})
}
