// 反复活冷冻（freezing）端到端回归：freezing 是画布自己的倒计时字段——
// 入口 1「判断是否冷冻」拦下冷冻期间的 agent 活动（工具调用/文本输出），
// 用户消息不受影响；入口 4「冷冻倒计时」（独立的 1s Trigger: Timer 容器）
// 每拍把 freezing 减 1，减到 0 就停手。Go 侧不再有按状态名预筛的反复活
// 闸门（已删除，改由画布决策），也不再有 Frozen 布尔（连根删除）。
package topologystore

import (
	"encoding/json"
	"strconv"
	"strings"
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

// TestBuiltinFlowFreezingSweepDecrements 1s 冷冻倒计时入口的递减：freezing=3
// 跑一拍变 2，减到 0 后不再写（不会变负）。递减由入口 4 的
// 逐行冷冻递减容器驱动（runSweepOnce 会点火画布上每个 1s Timer）。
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

// freezeDoc 是出厂画布在冷冻相关断言里的投影（节点/边的最小字段集）。
type freezeDoc struct {
	Nodes []struct {
		ID   string `json:"id"`
		Type string `json:"type"`
		Data struct {
			CustomTitle string                     `json:"customTitle"`
			Title       string                     `json:"title"`
			Parent      string                     `json:"parent"`
			Children    []string                   `json:"children"`
			ArrayField  string                     `json:"arrayField"`
			Values      map[string]json.RawMessage `json:"values"`
			Node        struct {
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

// TestBuiltinFlowFreezeCountdownEntrance pins 触发：冷冻倒计时（1s）on the factory
// canvas: a standalone Trigger: Timer(1s) container holding 读取全部会话 →
// 逐行冷冻递减 (判断是否冷冻 Freezing>0 → 冷冻递减 {"Freezing":"-1"}), wired
// only inside the new container (the old 冷冻·解冻 card and its Frozen
// propagation are gone), and the two reminder thresholds now gate on
// Freezing = 0.
func TestBuiltinFlowFreezeCountdownEntrance(t *testing.T) {
	const (
		trigger = "trigger-timer-freeze"
		cont    = "foreach-3"
		read    = "center/internal/nodelogic/datatable.go#SessionSheet#51"
		c26     = "center/internal/nodelogic/condition.go#Condition#26"
		ss42    = "center/internal/nodelogic/datatable.go#SessionSheet#42"
		co30    = "center/internal/nodelogic/constant.go#Constant#30"
		port    = "port-in-foreach-3-226"
	)
	var doc freezeDoc
	if err := json.Unmarshal(BuiltinDefaultFlow(), &doc); err != nil {
		t.Fatalf("flow unmarshal: %v", err)
	}
	byID := map[string]int{}
	for i, n := range doc.Nodes {
		byID[n.ID] = i
	}
	str := func(ni int, key string) string {
		t.Helper()
		var s string
		if err := json.Unmarshal(doc.Nodes[ni].Data.Values[key], &s); err != nil {
			t.Fatalf("%s 的 values[%s] 解析失败: %v", doc.Nodes[ni].ID, key, err)
		}
		return s
	}

	// 触发器容器：role=trigger / timer / periodSeconds=1，标题「触发：冷冻倒计时（1s）」，在顶层。
	ti, ok := byID[trigger]
	if !ok {
		t.Fatal("出厂画布缺少 冷冻倒计时触发容器 trigger-timer-freeze")
	}
	tn := doc.Nodes[ti]
	if tn.Type != "foreach" || tn.Data.Node.Role != "trigger" || tn.Data.Node.TriggerKind != "timer" {
		t.Fatalf("%s 不是 Trigger: Timer 容器：type=%q role=%q kind=%q", trigger, tn.Type, tn.Data.Node.Role, tn.Data.Node.TriggerKind)
	}
	if tn.Data.CustomTitle != "触发：冷冻倒计时（1s）" {
		t.Fatalf("冷冻倒计时触发容器的 customTitle = %q", tn.Data.CustomTitle)
	}
	if got := str(ti, "periodSeconds"); got != "1" {
		t.Fatalf("冷冻倒计时触发容器的 periodSeconds = %q, want 1", got)
	}
	if tn.Data.Parent != "" {
		t.Fatalf("触发器容器不能在别的容器里（parent=%q）", tn.Data.Parent)
	}
	if got := strings.Join(tn.Data.Children, ","); got != read+","+cont {
		t.Fatalf("冷冻倒计时触发容器成员 = %s，want 读取全部会话 + 逐行冷冻递减", got)
	}

	// 逐行冷冻递减：只装 判断是否冷冻 / 冷冻递减 / 冷冻递减写入值。
	ci, ok := byID[cont]
	if !ok {
		t.Fatal("出厂画布缺少 foreach-3（逐行冷冻递减）")
	}
	cn := doc.Nodes[ci]
	if cn.Type != "foreach" || cn.Data.Parent != trigger {
		t.Fatalf("foreach-3 type=%q parent=%q，want foreach / %s", cn.Type, cn.Data.Parent, trigger)
	}
	if cn.Data.CustomTitle != "逐行冷冻递减" {
		t.Fatalf("foreach-3 customTitle = %q", cn.Data.CustomTitle)
	}
	if got := strings.Join(cn.Data.Children, ","); got != c26+","+ss42+","+co30 {
		t.Fatalf("foreach-3 成员 = %s", got)
	}
	if got := doc.Nodes[ci].Data.ArrayField; got != "" {
		t.Fatalf("foreach-3 arrayField = %q，want 空", got)
	}
	ri := byID[read]
	if doc.Nodes[ri].Data.Parent != trigger || str(ri, "op") != "read" || str(ri, "outputMode") != "all" {
		t.Fatalf("读取全部会话接线错误：parent=%q op=%q outputMode=%q", doc.Nodes[ri].Data.Parent, str(ri, "op"), str(ri, "outputMode"))
	}
	if got := str(byID[c26], "rules"); !strings.Contains(got, `"field":"Freezing"`) || !strings.Contains(got, `"op":">"`) {
		t.Fatalf("判断是否冷冻规则 = %q，want Freezing > 0", got)
	}
	if got := str(byID[co30], "valueType"); got != "json" {
		t.Fatalf("冷冻递减写入值 valueType = %q", got)
	}
	if got := str(byID[co30], "value"); got != `{"Freezing":"-1"}` {
		t.Fatalf("冷冻递减写入值 = %q", got)
	}

	// 连线：读取 → 容器数组口；数组口 → 条件；条件 → 递减；常量 → 递减写入值。
	linked := func(src, srcHandle, tgt, tgtHandle string) bool {
		for _, e := range doc.Edges {
			if e.Source == src && e.SourceHandle == srcHandle && e.Target == tgt && e.TargetHandle == tgtHandle {
				return true
			}
		}
		return false
	}
	if !linked(read, "out", cont, "gin:"+port) {
		t.Fatal("读取全部会话没有接到逐行冷冻递减的数组入口")
	}
	if !linked(port, "o", c26, "in:data") {
		t.Fatal("数组入口没有接到 判断是否冷冻")
	}
	if !linked(c26, "out:frozen", ss42, "in:data") {
		t.Fatal("判断是否冷冻的命中口没有接到 冷冻递减")
	}
	if !linked(co30, "out", ss42, "in:writeValues") {
		t.Fatal("冷冻递减写入值没有接到 冷冻递减")
	}
	// 卡片外入边必须消失：递减只在入口 4 内执行一次。
	for _, e := range doc.Edges {
		if e.Target == c26 && e.Source != port {
			t.Fatalf("判断是否冷冻仍有卡片外入边：%+v", e)
		}
	}

	// 两处静默门限读 Freezing = 0（不再读已删除的 Frozen 布尔）。
	for _, gate := range []string{
		"center/internal/nodelogic/condition.go#Condition#9",
		"center/internal/nodelogic/condition.go#Condition#34",
	} {
		got := str(byID[gate], "rules")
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
		if banned[n.Data.CustomTitle] || banned[n.Data.Title] {
			t.Fatalf("已删除的 Frozen 分支节点仍在画布上：%s（%q）", n.ID, n.Data.CustomTitle)
		}
	}
	if raw := string(BuiltinDefaultFlow()); strings.Contains(raw, "Frozen") {
		t.Fatal("画布仍引用已删除的 Frozen 布尔（写入值/条件/枚举残留）")
	}
}
