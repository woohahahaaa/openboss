package nodelogic

import (
	"encoding/json"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// newChainSheet 建一张带父子关系的活动表：父 P 挂两个子 C1(working)、C2(stopped)。
// 状态由画布写入面盖（Go 创建行不再写任何状态）。
func newChainSheet(t *testing.T) *sheet.Sheet {
	t.Helper()
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	sh.EnsureNodeForHost("opencode", "h1", "P", nil)
	sh.EnsureNodeForHost("opencode", "h1", "C1", []string{"P"})
	sh.EnsureNodeForHost("opencode", "h1", "C2", []string{"P"})
	for id, state := range map[string]string{"C1": "working", "C2": "stopped"} {
		rec := base.EditSheet(base.SheetOption{
			Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
			WriteField: "State", NewValue: state, Mode: "writeThenRead",
		})
		if r, _ := rec["record"].(map[string]any); r == nil || r["State"] != state {
			t.Fatalf("%s 置 %s 失败: %v", id, state, rec["record"])
		}
	}
	return sh
}

// Test子会话状态判断Count 数量语义：命中状态清单的 child 个数 + 命中列表。
func Test子会话状态判断Count(t *testing.T) {
	newChainSheet(t)
	defer base.SetRuntime(nil)
	out := ChildCheck(map[string]any{
		"sessionID":       "P",
		"childSessionIDs": []string{"C1", "C2"},
	}, "working;subsession_working", "State")
	if out["count"] != 1 {
		t.Fatalf("数量 = %v, want 1（C1）", out["count"])
	}
	if out["childCount"] != 2 {
		t.Fatalf("子会话数 = %v, want 2", out["childCount"])
	}
	hit, _ := out["matched"].([]any)
	if len(hit) != 1 || hit[0] != "C1" {
		t.Fatalf("命中 = %v, want [C1]", hit)
	}
	if out["sessionID"] != "P" {
		t.Fatalf("上游字段应透传: %v", out["sessionID"])
	}
}

// Test子会话状态判断Zero 没有命中：数量 0（判断交给下游条件节点）。
func Test子会话状态判断Zero(t *testing.T) {
	newChainSheet(t)
	defer base.SetRuntime(nil)
	out := ChildCheck(map[string]any{
		"sessionID":       "P",
		"childSessionIDs": []string{"C1", "C2"},
	}, "stopped;sick", "State")
	if out["count"] != 1 {
		t.Fatalf("数量 = %v, want 1（C2 停着）", out["count"])
	}
	out = ChildCheck(map[string]any{
		"sessionID":       "P",
		"childSessionIDs": []string{"C1", "C2"},
	}, "sick", "State")
	if out["count"] != 0 {
		t.Fatalf("无命中应 0: %v", out["count"])
	}
}

// Test子会话状态判断EmptyStatesZero 状态清单留空 = 零命中（清单是画布数据，
// 节点不再自带硬编码回落清单）；状态口径（调色板预设
// states=working;subsession_working + field=State）照常数数。
func Test子会话状态判断EmptyStatesZero(t *testing.T) {
	newChainSheet(t)
	defer base.SetRuntime(nil)
	data := map[string]any{
		"sessionID":       "P",
		"childSessionIDs": []string{"C1", "C2"},
	}
	out := ChildCheck(data, "", "")
	if out["count"] != 0 {
		t.Fatalf("清单留空应零命中（不再有默认清单）: %v", out["count"])
	}
	if out["childCount"] != 2 {
		t.Fatalf("子会话数 = %v, want 2", out["childCount"])
	}
	// 预设口径：states=working;subsession_working + field=State 数「活着的子会话」。
	out = ChildCheck(data, "working;subsession_working", "State")
	if out["count"] != 1 {
		t.Fatalf("状态口径应命中 C1: %v", out["count"])
	}
	hit, _ := out["matched"].([]any)
	if len(hit) != 1 || hit[0] != "C1" {
		t.Fatalf("命中 = %v, want [C1]", hit)
	}
}

// Test子会话状态判断SheetFallback 包里没有 childSessionIDs 时按 sessionID 查表取孩子。
func Test子会话状态判断SheetFallback(t *testing.T) {
	newChainSheet(t)
	defer base.SetRuntime(nil)
	out := ChildCheck(map[string]any{"sessionID": "P"}, "working", "State")
	if out["count"] != 1 || out["childCount"] != 2 {
		t.Fatalf("表回退: 数量=%v 子会话数=%v", out["count"], out["childCount"])
	}
}

// Test子会话状态判断NoSheet 无表时安全降级：数量 0、不 panic。
func Test子会话状态判断NoSheet(t *testing.T) {
	base.SetRuntime(nil)
	base.SetSheet(nil)
	out := ChildCheck(map[string]any{"sessionID": "P"}, "", "")
	if out["count"] != 0 || out["childCount"] != 0 {
		t.Fatalf("无表应 0: %v / %v", out["count"], out["childCount"])
	}
}

// Test子会话状态判断RunnerDispatchAux 分发：节点名与新名一致，状态清单走外接输入口（常量）。
func Test子会话状态判断RunnerDispatchAux(t *testing.T) {
	newChainSheet(t)
	defer base.SetRuntime(nil)
	out, err := runNode(base.NodeContext{
		ID:     "test#ChildCheck",
		Name:   "Child Check",
		Values: map[string]string{"field": "State"},
		Packet: map[string]any{"sessionID": "P", "childSessionIDs": []string{"C1", "C2"}},
		Aux: map[string]map[string]any{
			"test#ChildCheck": {"states": map[string]any{"value": "stopped"}},
		},
	})
	if err != nil {
		t.Fatalf("runNode: %v", err)
	}
	outMap, _ := out.(map[string]any)
	if outMap["count"] != 1 {
		t.Fatalf("常量外接 stopped 应命中 C2: %v", outMap["count"])
	}
}

// Test子会话状态判断RunnerConfigStates 分发：状态清单也可以来自节点配置
// （调色板预设 states=working;subsession_working，或「暴露到父级」后由编组
// 面板提供的值），外接输入口仍然优先。
func Test子会话状态判断RunnerConfigStates(t *testing.T) {
	newChainSheet(t)
	defer base.SetRuntime(nil)
	data := map[string]any{"sessionID": "P", "childSessionIDs": []string{"C1", "C2"}}
	// 配置口径：field 留空走节点默认 State，states 走配置值。
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "C2",
		WriteField: "State", NewValue: "subsession_working", Mode: "writeThenRead",
	})
	out, err := runNode(base.NodeContext{
		ID:     "test#ChildCheck",
		Name:   "Child Check",
		Values: map[string]string{"states": "subsession_working"},
		Packet: data,
	})
	if err != nil {
		t.Fatalf("runNode: %v", err)
	}
	m, _ := out.(map[string]any)
	if m["count"] != 1 {
		t.Fatalf("配置清单应命中 subsession_working 的 C2: %v", m["count"])
	}
	// 外接输入口（常量节点）仍然优先于配置值：把 C2 改成 stopped 后，配置
	// 清单（subsession_working）已不命中它，外接清单命中 → 证明外接赢。
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "C2",
		WriteField: "State", NewValue: "stopped", Mode: "writeThenRead",
	})
	out, err = runNode(base.NodeContext{
		ID:     "test#ChildCheck",
		Name:   "Child Check",
		Values: map[string]string{"states": "subsession_working", "field": "State"},
		Packet: data,
		Aux:    map[string]map[string]any{"test#ChildCheck": {"states": map[string]any{"value": "stopped"}}},
	})
	if err != nil {
		t.Fatalf("runNode(aux): %v", err)
	}
	m, _ = out.(map[string]any)
	if m["count"] != 1 {
		t.Fatalf("外接 counts 清单应命中 C2(stopped): %v", m["count"])
	}
}

// Test子会话状态判断SheetDiscovery 合并后的 ChildCheck 在活动表里按
// parentSessionID 发现直接子会话（旧 Subsession Check 的发现口径）：agent/host
// 过滤生效，count / childCount / matched / hasActive 与身份三键齐备。
func Test子会话状态判断SheetDiscovery(t *testing.T) {
	sh := sheet.New(5, nil)
	sh.EnsureNodeForHost("opencode", "h1", "P", nil)
	sh.EnsureNodeForHost("opencode", "h1", "C1", []string{"P"})
	sh.EnsureNodeForHost("opencode", "h1", "C2", []string{"P"})
	sh.EnsureNodeForHost("opencode", "h1", "C3", []string{"P"})
	sh.EnsureNodeForHost("opencode", "h1", "OTHER", nil)
	sh.EnsureNodeForHost("other", "h1", "C4", []string{"P"})

	base.SetRuntime(&base.Runtime{Sheet: sh})
	base.SetSheet(sh)
	defer base.SetRuntime(nil)

	set := func(id, state string) {
		t.Helper()
		base.EditSheet(base.SheetOption{
			Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
			WriteField: "State", NewValue: state, Mode: "writeThenRead",
		})
	}
	set("C1", "subsession_working")
	set("C2", "stopped")
	set("C3", "stopped")
	set("C4", "working")

	out := ChildCheck(map[string]any{"sessionID": "P", "agent": "opencode", "host": "h1"},
		"working;subsession_working", "State")
	if out["count"] != 1 {
		t.Fatalf("count = %v, want 1 (only C1 live, C2/C3 stopped, C4 other agent)", out["count"])
	}
	if out["childCount"] != 3 {
		t.Fatalf("childCount = %v, want 3 (C4 换 agent 应被过滤)", out["childCount"])
	}
	if out["hasActive"] != true {
		t.Fatalf("hasActive = %v, want true", out["hasActive"])
	}
	hit, _ := out["matched"].([]any)
	if len(hit) != 1 || hit[0] != "C1" {
		t.Fatalf("matched = %v, want [C1]", hit)
	}
	if out["sessionID"] != "P" || out["agent"] != "opencode" || out["host"] != "h1" {
		t.Fatalf("identity not passed through: %+v", out)
	}

	// No live child → false.
	set("C1", "stopped")
	out = ChildCheck(map[string]any{"sessionID": "P", "agent": "opencode", "host": "h1"},
		"working;subsession_working", "State")
	if out["count"] != 0 || out["hasActive"] != false {
		t.Fatalf("count = %v hasActive = %v, want 0/false", out["count"], out["hasActive"])
	}

	// Identity may be supplied by the record (agentType/hostID) instead.
	out = ChildCheck(map[string]any{"sessionID": "P", "agentType": "opencode", "hostID": "h1"},
		"working;subsession_working", "State")
	if out["agent"] != "opencode" || out["host"] != "h1" {
		t.Fatalf("agentType/hostID aliases not honored: %+v", out)
	}
}

// Test子会话状态判断SheetConfigDrivesCount 表发现的子会话照样按节点配置的
// 状态清单与比对字段计数——清单/字段都是画布数据：改名后的活状态只有被清单
// 写中才计数，终态不算，清单留空 = 零命中，字段留空回落 State。
func Test子会话状态判断SheetConfigDrivesCount(t *testing.T) {
	sh := sheet.New(5, nil)
	sh.EnsureNodeForHost("opencode", "h1", "P", nil)
	sh.EnsureNodeForHost("opencode", "h1", "renamedLive", []string{"P"})
	sh.EnsureNodeForHost("opencode", "h1", "renamedTerminal", []string{"P"})
	sh.EnsureNodeForHost("opencode", "h1", "frozenChild", []string{"P"})

	base.SetRuntime(&base.Runtime{Sheet: sh})
	base.SetSheet(sh)
	defer base.SetRuntime(nil)

	ra, _ := sh.Find("renamedLive")
	ra.State = "running"
	rt, _ := sh.Find("renamedTerminal")
	rt.State = "removed"
	fz, _ := sh.Find("frozenChild")
	fz.State = "working"
	fz.Freezing = 5

	data := map[string]any{"sessionID": "P", "agent": "opencode", "host": "h1"}
	out := ChildCheck(data, "running", "State")
	if out["count"] != 1 {
		t.Fatalf("count = %v, want 1 (the list names the renamed live state)", out["count"])
	}
	out = ChildCheck(data, "removed", "State")
	if out["count"] != 1 {
		t.Fatalf("count = %v, want 1 (the list names the renamed terminal state)", out["count"])
	}
	// Blank field falls back to State.
	out = ChildCheck(data, "working", "")
	if out["count"] != 1 {
		t.Fatalf("blank field must fall back to State: %v", out["count"])
	}
	// A non-state field can be compared too (e.g. the anti-revive countdown).
	out = ChildCheck(data, "5", "Freezing")
	if out["count"] != 1 {
		t.Fatalf("field=Freezing list=5 count = %v, want 1", out["count"])
	}
	// Empty list = zero hits (no hardcoded fallback).
	out = ChildCheck(data, "", "State")
	if out["count"] != 0 {
		t.Fatalf("empty list must be zero hits: %v", out["count"])
	}
}

// Test子会话状态判断PacketListFallback 表里找不到孩子（父会话不在表里 / 无表）
// 时退回包内 childSessionIDs——旧 ChildCheck 画布的给法，合并后仍然有效。
func Test子会话状态判断PacketListFallback(t *testing.T) {
	newChainSheet(t)
	defer base.SetRuntime(nil)
	out := ChildCheck(map[string]any{
		"sessionID":       "GHOST",
		"childSessionIDs": []string{"C1", "C2"},
	}, "working;subsession_working", "State")
	if out["count"] != 1 || out["childCount"] != 2 {
		t.Fatalf("包内清单回退: 数量=%v 子会话数=%v", out["count"], out["childCount"])
	}
	hit, _ := out["matched"].([]any)
	if len(hit) != 1 || hit[0] != "C1" {
		t.Fatalf("命中 = %v, want [C1]", hit)
	}
}

// Test子会话状态判断LegacyAliasesDispatch 现面板名 Subsession Check 与旧
// subsessioncheck / ChildCheck / Child Check / SubsessionCheck 等画布的节点名
// 都分发到合并后的实现：存量画布照跑，行为与 Child Check 一致。
func Test子会话状态判断LegacyAliasesDispatch(t *testing.T) {
	newChainSheet(t) // P 挂 C1(working) / C2(stopped)
	defer base.SetRuntime(nil)
	for _, name := range []string{"Subsession Check", "subsessioncheck", "ChildCheck", "Child Check", "SubsessionCheck"} {
		ctx := base.NodeContext{
			ID:     "test#SubsessionCheck",
			Name:   name,
			Values: map[string]string{"states": "working;subsession_working", "field": "State"},
			Packet: map[string]any{"sessionID": "P", "agent": "opencode", "host": "h1"},
		}
		out, err := runNode(ctx)
		if err != nil {
			t.Fatalf("%s: runNode: %v", name, err)
		}
		m, _ := out.(map[string]any)
		if m["count"] != 1 || m["childCount"] != 2 || m["hasActive"] != true {
			t.Fatalf("%s: 合并口径不符: %+v", name, m)
		}
	}
}

// Test条件判断ArrayEmptiness 为空/非空 按原始值判断数组字段。
func Test条件判断ArrayEmptiness(t *testing.T) {
	规则 := `[{"name":"hasChild","match":"all","conds":[{"field":"childSessionIDs","op":"notEmpty","value":""}]}]`
	hit := Condition(map[string]any{"childSessionIDs": []string{"C1"}}, 规则)
	if hit["matched"] != "hasChild" {
		t.Fatalf("非空数组应命中 有child, got %v", hit["matched"])
	}
	miss := Condition(map[string]any{"childSessionIDs": []string{}}, 规则)
	if miss["matched"] != "other" {
		t.Fatalf("空数组应走 其他, got %v", miss["matched"])
	}
}

// TestEntry1ChainFullFlow 入口1 全链路（真实引擎 + 真实 sheet）：活跃事件
// 只把会话复活成 working——即使有活跃子会话也不再由入口1 即时提升
// subsession_working（提升/退回统一交给入口3 的子会话检查节点）。
func TestEntry1ChainFullFlow(t *testing.T) {
	sh := newChainSheet(t)
	defer base.SetRuntime(nil)
	base.SetSheet(sh)
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "P",
		WriteField: "State", NewValue: "stopped", Mode: "writeThenRead",
	})
	eng := entry1TestEngine(t)

	ev := map[string]any{"sessionID": "P", "eventType": "user_text_input", "agent": "opencode", "host": "h1"}
	if err := eng.Run(ev); err != nil {
		t.Fatalf("Run: %v", err)
	}
	pn, _ := sh.Find("P")
	if pn.State != "working" {
		t.Fatalf("活跃事件应复活为 working（提升交给入口3）: P.State = %q", pn.State)
	}
	c2, _ := sh.Find("C2")
	if c2.State != "stopped" {
		t.Fatalf("child 记录不应被父事件改写: C2.State = %q", c2.State)
	}

	// 子会话全停后再来活跃事件，仍然只写 working。
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "C1",
		WriteField: "State", NewValue: "stopped", Mode: "writeThenRead",
	})
	if err := eng.Run(ev); err != nil {
		t.Fatalf("Run2: %v", err)
	}
	pn, _ = sh.Find("P")
	if pn.State != "working" {
		t.Fatalf("child 全停: P.State = %q, want working", pn.State)
	}
}

// TestEntry1ChainAgentTextStopped 入口1 ③：Agent 输出文字且当前 stopped → 不动。
func TestEntry1ChainAgentTextStopped(t *testing.T) {
	sh := newChainSheet(t)
	defer base.SetRuntime(nil)
	base.SetSheet(sh)
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "P",
		WriteField: "State", NewValue: "stopped", Mode: "writeThenRead",
	})
	eng := entry1TestEngine(t)
	if err := eng.Run(map[string]any{"sessionID": "P", "eventType": "agent_text_output", "agent": "opencode", "host": "h1"}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	pn, _ := sh.Find("P")
	if pn.State != "stopped" {
		t.Fatalf("stopped 会话的 Agent 输出不应改变状态: P.State = %q", pn.State)
	}
}

// TestEntry1ChainBossTool 入口1 ⑤：boss stop 与 progress 100%/0 秒共用停止链
// （清进度 → stopped）；子会话的 subsession_working 提升/退回由入口3 轮询统一
// 裁决，入口1 不再即时提升；boss quiet 与有效进度调 boss 回调，有效进度落 working。
func TestEntry1ChainBossTool(t *testing.T) {
	cases := []struct {
		name      string
		eventType string
		extra     map[string]any
		childless bool
		wantBoss  bool
		wantState string
		wantClear bool
	}{
		{"boss quiet", "boss_quiet", map[string]any{"minutes": float64(10)}, false, true, "working", false},
		{"boss stop, live child", "boss_stop", nil, false, false, "stopped", true},
		{"boss stop, no child", "boss_stop", nil, true, false, "stopped", true},
		{"progress 50%, live child", "boss_progress", map[string]any{"progressPercent": float64(50), "remainingSeconds": float64(600)}, false, true, "working", false},
		{"progress 50%, no child", "boss_progress", map[string]any{"progressPercent": float64(50), "remainingSeconds": float64(600)}, true, true, "working", false},
		{"progress 100%, live child", "boss_progress", map[string]any{"progressPercent": float64(100)}, false, false, "stopped", true},
		{"progress 100%, no child", "boss_progress", map[string]any{"progressPercent": float64(100)}, true, false, "stopped", true},
		{"progress 0s, no child", "boss_progress", map[string]any{"remainingSeconds": float64(0)}, true, false, "stopped", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			sh := sheet.New(5, nil)
			sh.EnsureNodeForHost("opencode", "h1", "P", nil)
			if !tc.childless {
				sh.EnsureNodeForHost("opencode", "h1", "C1", []string{"P"})
			}
			// 行先落在画布的正常在跑写下（State=working）：Go 创建行
			// 不再写任何状态，stop 分支之外的用例就靠这份种子观察「没被改」。
			n, _ := sh.Find("P")
			n.State = "working"
			// 预置进度字段，观察 stop 分支是否清空 / 有效进度是否更新。
			pct, secs := 30, int64(300)
			sh.UpdateProgress("P", &pct, &secs)
			sh.SetProgressRemindedAt("P", 1234)

			bossCalls := 0
			base.SetRuntime(&base.Runtime{
				Sheet: sh,
				Boss: func(eventType, sessionID string, detail map[string]any) (bool, string) {
					bossCalls++
					if eventType == "boss_progress" {
						var p *int
						var r *int64
						if v, ok := detail["progressPercent"].(float64); ok {
							x := int(v)
							p = &x
						}
						if v, ok := detail["remainingSeconds"].(float64); ok {
							x := int64(v)
							r = &x
						}
						sh.UpdateProgress(sessionID, p, r)
					}
					return true, "ok"
				},
			})
			defer base.SetRuntime(nil)
			base.SetSheet(sh)
			eng := entry1TestEngine(t)
			ev := map[string]any{"sessionID": "P", "eventType": tc.eventType, "agent": "opencode", "host": "h1"}
			for k, v := range tc.extra {
				ev[k] = v
			}
			if err := eng.Run(ev); err != nil {
				t.Fatalf("Run: %v", err)
			}
			if (bossCalls == 1) != tc.wantBoss {
				t.Fatalf("boss 回调 = %d, wantBoss=%v", bossCalls, tc.wantBoss)
			}
			pn, _ := sh.Find("P")
			if pn.State != tc.wantState {
				t.Fatalf("P.State = %q, want %q", pn.State, tc.wantState)
			}
			cleared := pn.ProgressReportedAt == 0 && pn.ProgressPercent == nil && pn.RemainingSeconds == nil && pn.ProgressRemindedAt == 0
			if tc.wantClear && !cleared {
				t.Fatalf("stop 分支应清空进度字段: %+v", pn)
			}
			if !tc.wantClear && pn.ProgressReportedAt == 0 {
				t.Fatalf("有效进度/quiet 不应清空进度字段: %+v", pn)
			}
		})
	}
}

// TestEntry1ChainUnroutedEvents 五类之外的事件一律不动。
func TestEntry1ChainUnroutedEvents(t *testing.T) {
	sh := newChainSheet(t)
	defer base.SetRuntime(nil)
	base.SetSheet(sh)
	eng := entry1TestEngine(t)
	for _, et := range []string{"error", "session_deleted"} {
		if err := eng.Run(map[string]any{"sessionID": "C1", "eventType": et, "agent": "opencode", "host": "h1"}); err != nil {
			t.Fatalf("%s: %v", et, err)
		}
		n, _ := sh.Find("C1")
		if n.State != "working" {
			t.Fatalf("%s 不应改变状态: C1.State = %q", et, n.State)
		}
	}
}

// entry1TestEngine 构建入口1 画布（与 topologystore 保存的链路同构）。
func entry1TestEngine(t *testing.T) *base.Engine {
	t.Helper()
	eng, err := base.NewEngine([]byte(entry1TestFlow()), NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	return eng
}

// entry1TestFlow 入口1 链路定义：与新版默认画布同构——boss stop 与
// 100%/0 秒共用「清进度 → stopped」链；有效进度存字段后落 working；
// 子会话的 subsession_working 提升/退回由入口3 轮询统一裁决，入口1 不再判断；
// 活跃事件只负责复活成 working。
func entry1TestFlow() string {
	nodes := []map[string]any{
		fnNode("eye", "Eye Event", 0, 0, map[string]string{}),
		fnNode("cls", "Condition", 1, 0, map[string]string{"rules": clsRules()}),
		fnNode("bossq", "Boss Quiet", 2, -3, map[string]string{}),
		fnNode("clr", "Clear Progress", 2, -2, map[string]string{}),
		fnNode("wstop", "Session Sheet", 5, -1, sheetVals("State;EndAt;StateColor", "stopped;now;#f07900")),
		fnNode("cprog", "Condition", 2, -1, map[string]string{"rules": progStopRules()}),
		fnNode("stub", "Session Sheet", 3, -1, map[string]string{"op": "write", "matchFields": "sessionID", "writeFields": "", "newValues": "", "createIfMissing": "true"}),
		fnNode("bossp", "Boss Progress", 4, -1, map[string]string{}),
		fnNode("wvwork", "Session Sheet", 7, 0, sheetVals("State;StateColor", "working;#4cc157")),
		fnNode("rd3", "Session Sheet", 2, 1, sheetRead()),
		fnNode("cstop", "Condition", 3, 1, map[string]string{"rules": condJSON("isStopped", "State", "=", "stopped")}),
		fnNode("rdmain", "Session Sheet", 4, 1, sheetRead()),
		fnNode("cchild", "Condition", 5, 1, map[string]string{"rules": condJSON("hasChild", "childSessionIDs", "notEmpty", "")}),
		fnNode("wwork", "Session Sheet", 6, 1, sheetVals("State;LastValidAt;ReminderedCount", "working;now;0")),
	}
	type edge struct {
		ID           string `json:"id"`
		Source       string `json:"source"`
		Target       string `json:"target"`
		SourceHandle string `json:"sourceHandle"`
		TargetHandle string `json:"targetHandle"`
	}
	edges := []edge{
		{"e1", "eye", "cls", "out", "in:data"},
		{"e2a", "cls", "bossq", "out:bossQuiet", "in:data"},
		{"e2c", "cls", "clr", "out:bossStop", "in:data"},
		{"e2b", "cls", "cprog", "out:bossProgress", "in:data"},
		{"e2d", "clr", "wstop", "out", "in:data"},
		{"e2h", "cprog", "clr", "out:stop", "in:data"},
		{"e2i", "cprog", "stub", "out:other", "in:data"},
		{"e2j", "stub", "bossp", "out", "in:data"},
		{"e2n", "bossp", "wvwork", "out", "in:data"},
		{"e3", "cls", "rd3", "out:agentTextOutput", "in:data"},
		{"e4", "cls", "rdmain", "out:activeEvent", "in:data"},
		{"e5", "rd3", "cstop", "out", "in:data"},
		{"e6", "cstop", "rdmain", "out:other", "in:data"},
		{"e7", "rdmain", "cchild", "out", "in:data"},
		{"e8", "cchild", "wwork", "out:hasChild", "in:data"},
		{"e9", "cchild", "wwork", "out:other", "in:data"},
	}
	doc, err := json.Marshal(map[string]any{"layoutV": 52, "nodes": nodes, "edges": edges})
	if err != nil {
		return ""
	}
	return string(doc)
}

// progStopRules 与默认画布 Condition#3 同构：100% 或剩余 0 秒 = stop。
func progStopRules() string {
	return `[{"name":"stop","match":"any","conds":[{"field":"progressPercent","op":">=","value":"100"},{"field":"remainingSeconds","op":"<=","value":"0"}]}]`
}

// flowJSON 把节点/边拼成引擎可解析的 flow 文档。
func flowJSON(nodes []map[string]any, edges any) string {
	doc, err := json.Marshal(map[string]any{"layoutV": 37, "nodes": nodes, "edges": edges})
	if err != nil {
		return ""
	}
	return string(doc)
}

// fnNode 一个 function 节点：引擎视图的最小投影（data.node.name + values）。
func fnNode(id, name string, x, y int, values map[string]string) map[string]any {
	return map[string]any{
		"id":       id,
		"type":     "function",
		"position": map[string]any{"x": x * 360, "y": y * 240},
		"data": map[string]any{
			"node":   map[string]any{"id": id, "name": name},
			"values": values,
		},
	}
}

func sheetRead() map[string]string {
	return map[string]string{"op": "read", "matchFields": "sessionID;agent;host", "writeFields": "", "newValues": ""}
}

func sheetVals(字段, 值 string) map[string]string {
	return map[string]string{"op": "write", "matchFields": "sessionID", "writeFields": 字段, "newValues": 值}
}

func condJSON(name, field, op, value string) string {
	v := ""
	if value != "" {
		v = `,"value":"` + value + `"`
	}
	return `[{"name":"` + name + `","match":"all","conds":[{"field":"` + field + `","op":"` + op + `"` + v + `}]}]`
}

func clsRules() string {
	return `[{"name":"bossQuiet","match":"any","conds":[{"field":"eventType","op":"=","value":"boss_quiet"}]},{"name":"bossProgress","match":"any","conds":[{"field":"eventType","op":"=","value":"boss_progress"}]},{"name":"bossStop","match":"any","conds":[{"field":"eventType","op":"=","value":"boss_stop"}]},{"name":"agentTextOutput","match":"all","conds":[{"field":"eventType","op":"=","value":"agent_text_output"}]},{"name":"activeEvent","match":"any","conds":[{"field":"eventType","op":"=","value":"user_text_input;agent_tool_call"}]}]`
}
