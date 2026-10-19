// 反复活冷冻（freezing）端到端回归：Freezing 仍是画布字段——终态写入值把
// 它置 5（停止/暂停契约），入口 1「判断是否冷冻（入口门）」拦下冷冻期间的
// agent 工具调用，用户消息不受影响；agent 文字输出不再经过入口门，直接走
// 「刷新活动（不复活）」只刷新字段、绝不写 State；两处静默门限读
// Freezing = 0。每秒递减不再由画布做：sheet 服务内建 sweep（SweepFreezing）
// 把 Freezing > 0 的行每秒减 1，到 0 停手，重启从持久化值续跑（单测见
// internal/sheet）。Go 侧不再有按状态名预筛的反复活闸门（已删除，改由画布
// 决策），也不再有 Frozen 布尔（连根删除）。
package topologystore

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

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

// TestBuiltinFlowFreezingGate 入口 1 的反复活矩阵：agent 文字输出一律不复活
// （走「刷新活动（不复活）」，只刷新字段、绝不写 State）；工具调用在冷冻中
// 被「判断是否冷冻（入口门）」拦下、未冷冻照常复活（真实活动）；真实用户
// 消息永远复活（绕过入口门）。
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
		{"unfrozen agent text stays stopped", "agent_text_output", 0, "stopped"},
		{"unfrozen user message revives", "user_text_input", 0, "working"},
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

// TestBuiltinFlowTextOutputRefreshesWithoutReviving：agent_text_output 对
// 已停会话只刷新字段（LastValidAt / SessionName / Model），State 与 StateColor
// 原样保留，提醒计数保持不动（文字输出不是真实进展）——「boss_stop 之后 agent
// 输出文字又把会话写回 working」的回归钉在这里（agent_text_output 不再进复活链）。
func TestBuiltinFlowTextOutputRefreshesWithoutReviving(t *testing.T) {
	sh := newFreezeSheet(t)
	sh.EnsureNodeForHost("opencode", "h1", "S", nil)
	old := time.Now().Unix() - 100
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "S",
		WriteField: "State;StateColor;LastValidAt;ReminderedCount;SessionName",
		NewValue:   fmt.Sprintf("stopped;#f07900;%d;3;旧标题", old),
		Mode:       "writeThenRead",
	})

	eng := entry1Engine(t)
	if err := eng.Run(map[string]any{
		"sessionID": "S", "eventType": "agent_text_output",
		"agent": "opencode", "host": "h1",
		"sessionName": "新标题", "model": "m1",
	}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	n, ok := sh.Find("S")
	if !ok {
		t.Fatal("session row disappeared")
	}
	if n.State != "stopped" || n.StateColor != "#f07900" {
		t.Fatalf("文字输出不许写回状态: State=%q StateColor=%q, want stopped/#f07900", n.State, n.StateColor)
	}
	if n.LastValidAt <= old {
		t.Fatalf("文字输出应刷新活动时间: LastValidAt=%d, want > %d", n.LastValidAt, old)
	}
	if n.ReminderedCount != 3 {
		t.Fatalf("文字输出不许复位提醒计数: ReminderedCount=%d, want 3", n.ReminderedCount)
	}
	if n.SessionName != "新标题" || n.Model != "m1" {
		t.Fatalf("文字输出应刷新会话信息: SessionName=%q Model=%q", n.SessionName, n.Model)
	}
}

// TestBuiltinFlowTextOutputCreatesWorkingRow：表里还没有记录时，agent 文字
// 输出照旧建行并盖首次的 working（新建补充口）——保持「新会话首次被文字输出
// 观察」的现状；这是首次盖章，不是对已有记录的写回。
func TestBuiltinFlowTextOutputCreatesWorkingRow(t *testing.T) {
	sh := newFreezeSheet(t)
	eng := entry1Engine(t)
	if err := eng.Run(map[string]any{
		"sessionID": "NEW", "eventType": "agent_text_output",
		"agent": "opencode", "host": "h1", "sessionName": "新会话",
	}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	n, ok := sh.Find("NEW")
	if !ok {
		t.Fatal("文字输出应照旧建行（否则新会话在表上隐身）")
	}
	if n.State != "working" || n.StateColor != "#4cc157" {
		t.Fatalf("新建行首次盖章 = %q/%q, want working/#4cc157", n.State, n.StateColor)
	}
	if n.LastValidAt <= 0 {
		t.Fatalf("新建行缺出生时钟: %+v", n)
	}
}

// TestBuiltinFlowFreezingSweepAndGate 是 sheet 每秒 sweep 的端到端：终态写入
// 面把 Freezing 置 5 后，静默截止链（门限读 Freezing = 0）整段时间不放行；
// 5 拍 sweep 归零后，下一拍静默截止链放行提醒。递减本身是 sheet 服务的行为
// （SweepFreezing），画布不再有点火入口。
func TestBuiltinFlowFreezingSweepAndGate(t *testing.T) {
	sh := sheet.New(5, nil)
	var mu sync.Mutex
	sent := map[string]int{}
	base.SetRuntime(&base.Runtime{
		Sheet: sh,
		SendReminder: func(sid, _ string) bool {
			mu.Lock()
			sent[sid]++
			mu.Unlock()
			return true
		},
		RemindText:    func(source, sid string) string { return source + "@" + sid },
		RemoveSession: func(sid string) { sh.Remove(sid) },
	})
	t.Cleanup(func() { base.SetRuntime(nil) })

	now := time.Now().Unix()
	sh.EnsureNodeForHost("opencode", "h1", "S", nil)
	// 终态写入值同款字段集（State/EndAt/Freezing=5）：这里只让 Freezing 生效，
	// 静默时钟拨到已过期，验证的是归零前后门限的放行。
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "S",
		WriteField: "State;EndAt;Freezing;QuietSeconds;LastValidAt;ReminderedCount;LastRemindedAt",
		NewValue:   fmt.Sprintf("working;0;5;5;%d;0;0", now-100),
		Mode:       "writeThenRead",
	})
	if n, _ := sh.Find("S"); n.Freezing != 5 {
		t.Fatalf("终态写入后 Freezing = %d, want 5", n.Freezing)
	}

	// 冷冻中：静默截止链每拍都不放行。
	runSweepOnce(t, BuiltinDefaultFlow())
	mu.Lock()
	got := sent["S"]
	mu.Unlock()
	if got != 0 {
		t.Fatalf("冷冻中静默截止链放行提醒 %d 次，want 0", got)
	}

	// 5 拍 sheet sweep 归零；归零后停手（不会变负）。
	for i := 0; i < 5; i++ {
		if n := sh.SweepFreezing(); n != 1 {
			t.Fatalf("第 %d 拍 sweep 递减 %d 行，want 1", i+1, n)
		}
	}
	if n, _ := sh.Find("S"); n.Freezing != 0 {
		t.Fatalf("5 拍后 Freezing = %d, want 0", n.Freezing)
	}
	if n := sh.SweepFreezing(); n != 0 {
		t.Fatalf("归零后 sweep 仍递减 %d 行，want 0", n)
	}

	// 归零后门限放行：下一拍静默截止链发送提醒。
	runSweepOnce(t, BuiltinDefaultFlow())
	mu.Lock()
	got = sent["S"]
	mu.Unlock()
	if got != 1 {
		t.Fatalf("归零后静默截止链放行提醒 %d 次，want 1", got)
	}
}

// freezeDoc 是出厂画布在冷冻相关断言里的投影（节点/边的最小字段集）。
type freezeDoc struct {
	Nodes []struct {
		ID   string `json:"id"`
		Type string `json:"type"`
		Data struct {
			Nickname   string                     `json:"nickname"`
			Title      string                     `json:"title"`
			Parent     string                     `json:"parent"`
			Children   []string                   `json:"children"`
			ArrayField string                     `json:"arrayField"`
			Values     map[string]json.RawMessage `json:"values"`
			Node       struct {
				Role        string `json:"role"`
				TriggerKind string `json:"triggerKind"`
			} `json:"node"`
		} `json:"data"`
	} `json:"nodes"`
	Edges []struct {
		Source       string `json:"source"`
		SourceHandle string `json:"sourceHandle"`
		Target       string `json:"target"`
		TargetHandle string `json:"targetHandle"`
	} `json:"edges"`
}

// TestBuiltinFlowFreezeCountdownNotOnCanvas pins the split: the per-second
// decrement moved into the sheet service, so the factory canvas carries no
// freeze-countdown branch any more (the 入口 4 trigger container and its
// members are gone, and no value decrements Freezing — a canvas-side
// decrement would double-count with the sheet sweep). The canvas keeps its two
// ends: the terminal write values still arm Freezing=5, and both quiet-deadline
// gates still read Freezing = 0.
func TestBuiltinFlowFreezeCountdownNotOnCanvas(t *testing.T) {
	var doc freezeDoc
	if err := json.Unmarshal(BuiltinDefaultFlow(), &doc); err != nil {
		t.Fatalf("flow unmarshal: %v", err)
	}
	banned := map[string]bool{
		"入口 4：冷冻倒计时": true, "逐行冷冻递减": true,
		"判断是否冷冻": true, "冷冻递减": true, "冷冻递减写入值": true,
	}
	for _, n := range doc.Nodes {
		if banned[n.Data.Nickname] {
			t.Fatalf("冷冻倒计时分支仍在画布上：%s（%q）", n.ID, n.Data.Nickname)
		}
		if n.ID == "trigger-timer-freeze" || n.Data.Parent == "trigger-timer-freeze" {
			t.Fatalf("冷冻倒计时触发器容器仍在画布上：%s", n.ID)
		}
	}
	raw := string(BuiltinDefaultFlow())
	if strings.Contains(raw, `\"Freezing\":\"-1\"`) {
		t.Fatal("画布仍携带 Freezing 递减写入值——倒计时归 sheet 服务的 SweepFreezing")
	}
	if !strings.Contains(raw, `\"Freezing\":\"5\"`) {
		t.Fatal("画布终态写入值必须继续携带 Freezing=5（谁进冷冻/冻几秒是画布数据）")
	}

	// 两处静默门限照旧读 Freezing = 0（归零后放行的画布口径不变）。
	byID := map[string]int{}
	for i, n := range doc.Nodes {
		byID[n.ID] = i
	}
	for _, gate := range []string{
		"center/internal/nodelogic/condition.go#Condition#9",
		"center/internal/nodelogic/condition.go#Condition#34",
	} {
		gi, ok := byID[gate]
		if !ok {
			t.Fatalf("出厂画布缺少静默门限 %s", gate)
		}
		var got string
		if err := json.Unmarshal(doc.Nodes[gi].Data.Values["rules"], &got); err != nil {
			t.Fatalf("%s rules 解析失败: %v", gate, err)
		}
		if !strings.Contains(got, `{"field":"Freezing","op":"=","value":"0"}`) {
			t.Fatalf("%s 的门限 = %q，want Freezing = 0", gate, got)
		}
	}
}

// TestBuiltinFlowHasNoFrozenBranch pins the full removal of the Frozen boolean:
// the 冷冻·解冻 card's propagation nodes are gone from the canvas and no value
// anywhere references the field any more.
func TestBuiltinFlowHasNoFrozenBranch(t *testing.T) {
	var doc freezeDoc
	if err := json.Unmarshal(BuiltinDefaultFlow(), &doc); err != nil {
		t.Fatalf("flow unmarshal: %v", err)
	}
	banned := map[string]bool{
		"检查活跃类别子": true, "检查冷冻子": true, "判断子级冻结": true,
		"判断需要冻结": true, "判断需要解冻": true, "写冻结": true, "写解冻": true,
		"活跃子状态清单": true, "冻结写入值": true, "解冻写入值": true, "冷冻·解冻": true,
	}
	for _, n := range doc.Nodes {
		if banned[n.Data.Nickname] || banned[n.Data.Title] {
			t.Fatalf("已删除的 Frozen 分支节点仍在画布上：%s（%q）", n.ID, n.Data.Nickname)
		}
	}
	if raw := string(BuiltinDefaultFlow()); strings.Contains(raw, "Frozen") {
		t.Fatal("画布仍引用已删除的 Frozen 布尔（写入值/条件/枚举残留）")
	}
}
