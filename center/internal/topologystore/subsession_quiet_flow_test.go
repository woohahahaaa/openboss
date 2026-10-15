// 出入口3（1s 定时扫表链）的「父会话在等子会话」静默口径端到端：
// 有活跃子会话时父会话被标 subsession_working，静默门自己也判「无活跃子」——
// 即使父会话的活动时间早就越过阈值也不提醒（等子会话的整段时间不算父会话的
// 静默）；子会话离开活跃清单后父会话退回 working 并重新起算静默计时，只有父
// 会话真正空闲满阈值才提醒。两条口径都在出厂画布上（不是测试夹具的同构副本）。
package topologystore

import (
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// TestBuiltinFlowParentWaitingOnChildIsNotReminded 误报回归：父会话等子会话期间
// 不触发静默提醒；子会话结束后静默计时重新起算；真正空闲满阈值才提醒。
func TestBuiltinFlowParentWaitingOnChildIsNotReminded(t *testing.T) {
	sh := sheet.New(5, nil)
	var mu sync.Mutex
	sent := map[string]int{}
	base.SetRuntime(&base.Runtime{
		Sheet: sh,
		SendReminder: func(sid, text string) bool {
			mu.Lock()
			sent[sid]++
			mu.Unlock()
			return true
		},
		RemindText: func(source, sid string) string { return source + "@" + sid },
	})
	t.Cleanup(func() { base.SetRuntime(nil) })

	now := time.Now().Unix()
	sh.EnsureNodeForHost("opencode", "h1", "P", nil)
	sh.EnsureNodeForHost("opencode", "h1", "PC", []string{"P"})
	seed := func(id, fields, values string) {
		base.EditSheet(base.SheetOption{
			Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
			WriteField: fields, NewValue: values, Mode: "writeThenRead",
		})
	}
	// 父会话：working、阈值 5 秒、活动时间已陈旧 600 秒（等子会话期间时钟一直在走）。
	// 两行同阈值：阈值一律按行派生（quietDeadlineDue / quietDue），跨行不同阈值
	// 的串行口径不是这条回归要钉的东西（见 quiet_threshold_flow_test.go）。
	seed("P", "State;QuietSeconds;LastValidAt;ReminderedCount;LastRemindedAt", fmt.Sprintf("working;5;%d;0;0", now-600))
	seed("PC", "State;QuietSeconds;LastValidAt", fmt.Sprintf("working;5;%d", now))
	state := func(id string) string { n, _ := sh.Find(id); return n.State }
	lastValid := func(id string) int64 { n, _ := sh.Find(id); return n.LastValidAt }
	sentTo := func(id string) int { mu.Lock(); defer mu.Unlock(); return sent[id] }

	// 第 1 轮：父会话有活跃子 → 标 subsession_working；时钟早已过期也不提醒。
	runSweepOnce(t, BuiltinDefaultFlow())
	if got := sentTo("P"); got != 0 {
		t.Fatalf("父会话在等子会话期间不该被静默提醒：发送=%d", got)
	}
	if got := state("P"); got != "subsession_working" {
		t.Fatalf("父会话有活跃子应置 subsession_working，got %q", got)
	}
	if got := sentTo("PC"); got != 0 {
		t.Fatalf("子会话刚活动过不该被提醒：发送=%d", got)
	}

	// 第 2 轮：子会话停止（离开活跃清单）→ 父会话退回 working，静默计时重新起算。
	seed("PC", "State", "stopped")
	runSweepOnce(t, BuiltinDefaultFlow())
	if got := state("P"); got != "working" {
		t.Fatalf("子会话结束后父会话应退回 working，got %q", got)
	}
	if got := lastValid("P"); got < now-2 {
		t.Fatalf("退回 working 必须重新起算静默计时（LastValidAt=now），got %d（now=%d）", got, now)
	}
	if got := sentTo("P"); got != 0 {
		t.Fatalf("退回的同一轮不该立刻提醒：发送=%d", got)
	}

	// 第 3 轮：退回后时钟是新的 → 仍不提醒（等子会话的时间没有被算成静默）。
	runSweepOnce(t, BuiltinDefaultFlow())
	if got := sentTo("P"); got != 0 {
		t.Fatalf("退回 working 后未满阈值不该提醒：发送=%d", got)
	}

	// 第 4 轮：父会话真正空闲超过阈值 → 照常提醒（阈值语义没有被改掉）。
	sh.SetLastActivityAt("P", now-100)
	runSweepOnce(t, BuiltinDefaultFlow())
	if got := sentTo("P"); got != 1 {
		t.Fatalf("真正空闲满阈值应提醒 1 次：发送=%d", got)
	}
	if n, _ := sh.Find("P"); n.ReminderedCount != 1 {
		t.Fatalf("提醒成功应记 1 次，got %d", n.ReminderedCount)
	}
}
