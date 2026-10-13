// 反复活冷冻（freezing）端到端回归：freezing 是画布自己的倒计时字段——
// 入口 1「判断是否冷冻」拦下冷冻期间的 agent 活动（工具调用/文本输出），
// 用户消息不受影响；1s 扫表链每拍把 freezing 减 1，减到 0 就停手。
// Go 侧不再有按状态名预筛的反复活闸门（已删除，改由画布决策）。
package topologystore

import (
	"strconv"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

func newFreezeSheet(t *testing.T) *sheet.Sheet {
	t.Helper()
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh, RemoveSession: sh.Remove})
	t.Cleanup(func() { base.SetRuntime(nil) })
	return sh
}

// writeFreezing 走 Session Sheet 的写入路径设置 freezing（同时覆盖字段的
// setter 注册）。
func writeFreezing(t *testing.T, sh *sheet.Sheet, id string, secs int) {
	t.Helper()
	res := base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
		WriteField: "Freezing", NewValue: strconv.Itoa(secs), Mode: "writeThenRead",
	})
	rec, _ := res["record"].(map[string]any)
	if rec == nil || rec["Freezing"] != secs {
		t.Fatalf("freezing 写入失败: %v", res["record"])
	}
}

func entry1Engine(t *testing.T) *base.Engine {
	t.Helper()
	eng, err := base.NewEngine(BuiltinDefaultFlow(), nodelogic.NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine(builtin): %v", err)
	}
	return eng
}

// TestBuiltinFlowFreezingGate 入口 1 的反复活矩阵：冷冻中只有真实用户消息
// 能复活会话；工具调用与 agent 文本被「判断是否冷冻」拦下；未冷冻时工具
// 调用照常复活。
func TestBuiltinFlowFreezingGate(t *testing.T) {
	cases := []struct {
		name      string
		eventType string
		freezing  int
		want      string
	}{
		{"frozen tool call stays stopped", "agent_tool_call", 5, "stopped"},
		{"frozen user message revives", "user_text_input", 5, "working"},
		{"unfrozen tool call revives", "agent_tool_call", 0, "working"},
		{"frozen agent text stays stopped", "agent_text_output", 2, "stopped"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			sh := newFreezeSheet(t)
			sh.EnsureNodeForHost("opencode", "h1", "S", nil)
			base.EditSheet(base.SheetOption{
				Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "S",
				WriteField: "State", NewValue: "stopped", Mode: "writeThenRead",
			})
			writeFreezing(t, sh, "S", tc.freezing)

			eng := entry1Engine(t)
			if err := eng.Run(map[string]any{
				"sessionID": "S", "eventType": tc.eventType,
				"agent": "opencode", "host": "h1",
			}); err != nil {
				t.Fatalf("Run: %v", err)
			}
			n, ok := sh.Find("S")
			if !ok {
				t.Fatal("session row disappeared")
			}
			if n.State != tc.want {
				t.Fatalf("State = %q, want %q", n.State, tc.want)
			}
		})
	}
}

// TestBuiltinFlowFreezingSweepDecrements 1s 扫表链的冷冻递减：freezing=3 跑
// 一拍变 2，减到 0 后不再写（不会变负）。
func TestBuiltinFlowFreezingSweepDecrements(t *testing.T) {
	sh := newFreezeSheet(t)
	sh.EnsureNodeForHost("opencode", "h1", "S", nil)
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "S",
		WriteField: "State", NewValue: "working", Mode: "writeThenRead",
	})
	writeFreezing(t, sh, "S", 3)

	runSweepOnce(t, BuiltinDefaultFlow())
	if n, _ := sh.Find("S"); n.Freezing != 2 {
		t.Fatalf("1s 扫表后 freezing = %d, want 2", n.Freezing)
	}
	runSweepOnce(t, BuiltinDefaultFlow())
	runSweepOnce(t, BuiltinDefaultFlow())
	if n, _ := sh.Find("S"); n.Freezing != 0 {
		t.Fatalf("递减到 0 后 freezing = %d, want 0", n.Freezing)
	}
	// 0 不触发写入：再扫一拍仍是 0（条件不命中、递减节点没有 other 边）。
	runSweepOnce(t, BuiltinDefaultFlow())
	if n, _ := sh.Find("S"); n.Freezing != 0 {
		t.Fatalf("freezing=0 时仍被递减: %d", n.Freezing)
	}
}
