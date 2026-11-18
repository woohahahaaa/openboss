// 静默阈值只从表读（缺陷 B：逐元素外接值串行）：
// 旧画布把「取静默阈值」的外接值喂进静默门（判断静默达标）与截止前置门
// （判断静默截止）的比较，逐元素扫表里该口会被下一行的 Extract 覆盖：延迟
// 入队的消费节点读到的是「最后一行」的阈值（P=5 秒的行被末行的 300 秒带偏、
// 漏提醒）；截止门虽在同一元素块内同拍读取，那也只是靠边序偶然正确，不是
// 机制保证。现在两道门都只认 Go 派生字段——静默门 quietDue（截止 + 提醒
// 冷却）、截止门 quietDeadlineDue（截止到点）——都按该行自己的 QuietSeconds
// 现算，阈值非法（<=0，含从未写入的空值）时恒 false = 本轮不执行；默认值
// 写入只在阈值非法时发生，表里已有合法值一律不再写。判定不再有外接比较值：
// 「取静默阈值」整卡从画布删除（已无消费方）。
// 四条口径都在出厂画布上钉住（不是同构夹具）。
package topologystore

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// quietHarness 装配静默测试的 runtime：真表 + 提醒投递账本。
type quietHarness struct {
	sh   *sheet.Sheet
	mu   sync.Mutex
	sent map[string]int
}

func newQuietHarness(t *testing.T) *quietHarness {
	t.Helper()
	h := &quietHarness{sh: sheet.New(5, nil), sent: map[string]int{}}
	base.SetRuntime(&base.Runtime{
		Sheet: h.sh,
		SendReminder: func(sid, _ string) bool {
			h.mu.Lock()
			h.sent[sid]++
			h.mu.Unlock()
			return true
		},
		RemindText:    func(source, sid string) string { return source + "@" + sid },
		RemoveSession: func(sid string) { h.sh.Remove(sid) },
	})
	t.Cleanup(func() { base.SetRuntime(nil) })
	return h
}

// seed 按字段逐列写一行（与入口3 同一条写表口径）。
func (h *quietHarness) seed(id, fields, values string) {
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
		WriteField: fields, NewValue: values, Mode: "writeThenRead",
	})
}

func (h *quietHarness) sentTo(id string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.sent[id]
}

func (h *quietHarness) row(t *testing.T, id string) *sheet.Node {
	t.Helper()
	n, ok := h.sh.Find(id)
	if !ok {
		t.Fatalf("行 %s 不在表里", id)
	}
	return n
}

// TestBuiltinFlowQuietDueUsesRowThreshold：表里阈值合法 → 按它判；不同行不同
// 阈值互不串（末行的阈值不会带偏前面的行，反之亦然）。
func TestBuiltinFlowQuietDueUsesRowThreshold(t *testing.T) {
	h := newQuietHarness(t)
	now := time.Now().Unix()
	// P 先、PC 后（深度优先顺序 = 扫表顺序）：P=5 秒已超时、PC=300 秒没到。
	// 旧缺陷下 P 的静默门延迟入队，读到 PC 的 300 秒 → 漏提醒；而 PC 若被
	// P 的 5 秒带偏则会被误提醒。两侧都不许发生。
	h.sh.EnsureNodeForHost("opencode", "h1", "P", nil)
	h.sh.EnsureNodeForHost("opencode", "h1", "PC", nil)
	h.seed("P", "State;QuietSeconds;LastValidAt;ReminderedCount;LastRemindedAt", fmt.Sprintf("working;5;%d;0;0", now-10))
	h.seed("PC", "State;QuietSeconds;LastValidAt;ReminderedCount;LastRemindedAt", fmt.Sprintf("working;300;%d;0;0", now-10))

	runSweepOnce(t, BuiltinDefaultFlow())
	if got := h.sentTo("P"); got != 1 {
		t.Fatalf("P 按自己的 5 秒阈值应提醒 1 次（被末行的 300 秒带偏？）：发送=%d", got)
	}
	if got := h.sentTo("PC"); got != 0 {
		t.Fatalf("PC 的 300 秒还没到，不该被提醒（被 P 的 5 秒带偏？）：发送=%d", got)
	}

	// 第二轮：P 已提醒（冷却内），PC 的活动时间拨旧 → 只有 PC 按自己的 300 秒到期。
	h.sh.SetLastActivityAt("PC", now-400)
	runSweepOnce(t, BuiltinDefaultFlow())
	if got := h.sentTo("P"); got != 1 {
		t.Fatalf("P 的提醒冷却未满，不该重复提醒：发送=%d", got)
	}
	if got := h.sentTo("PC"); got != 1 {
		t.Fatalf("PC 满自己的 300 秒阈值应提醒 1 次：发送=%d", got)
	}
	if n := h.row(t, "P"); n.ReminderedCount != 1 {
		t.Fatalf("P 提醒成功应记 1 次，got %d", n.ReminderedCount)
	}
	if n := h.row(t, "PC"); n.ReminderedCount != 1 {
		t.Fatalf("PC 提醒成功应记 1 次，got %d", n.ReminderedCount)
	}
}

// TestBuiltinFlowReminderSuccessKeepsStateColor：提醒成功不写红色（红是错误，
// 不是提醒），改成警告色 #f07900——提醒已发、等会话回应，点橙不当错看。
// 颜色仍只在提醒这一处改：agent 文字输出不写 StateColor（不复活链），橙色
// 会留到下一次工具调用/用户消息/进度回调恢复绿色。
func TestBuiltinFlowReminderSuccessKeepsStateColor(t *testing.T) {
	h := newQuietHarness(t)
	now := time.Now().Unix()
	h.sh.EnsureNodeForHost("opencode", "h1", "S", nil)
	h.seed("S", "State;StateColor;QuietSeconds;LastValidAt;ReminderedCount;LastRemindedAt",
		fmt.Sprintf("working;#4cc157;5;%d;0;0", now-10))

	runSweepOnce(t, BuiltinDefaultFlow())

	n := h.row(t, "S")
	if h.sentTo("S") != 1 {
		t.Fatalf("静默到期应提醒 1 次，发送=%d", h.sentTo("S"))
	}
	if n.ReminderedCount != 1 {
		t.Fatalf("提醒成功应记 1 次，got %d", n.ReminderedCount)
	}
	if n.StateColor != "#f07900" {
		t.Fatalf("提醒成功应改成警告色：StateColor = %q, want #f07900", n.StateColor)
	}
}

// TestBuiltinFlowQuietDueSkipsInvalidThreshold：表里阈值 <=0（含空值）是非法
// 数据 → 本轮不执行（不提醒）；同轮由默认值写入补上，写入后按新阈值照常判。
func TestBuiltinFlowQuietDueSkipsInvalidThreshold(t *testing.T) {
	h := newQuietHarness(t)
	now := time.Now().Unix()
	h.sh.EnsureNodeForHost("opencode", "h1", "zero", nil)
	h.sh.EnsureNodeForHost("opencode", "h1", "neg", nil)
	// 两行活动时间都已远超任何合法阈值，但阈值本身非法。
	h.seed("zero", "State;QuietSeconds;LastValidAt;ReminderedCount;LastRemindedAt", fmt.Sprintf("working;0;%d;0;0", now-600))
	h.seed("neg", "State;QuietSeconds;LastValidAt;ReminderedCount;LastRemindedAt", fmt.Sprintf("working;-5;%d;0;0", now-600))

	runSweepOnce(t, BuiltinDefaultFlow())
	if got := h.sentTo("zero"); got != 0 {
		t.Fatalf("阈值为空（0）是非法数据，本轮不该提醒：发送=%d", got)
	}
	if got := h.sentTo("neg"); got != 0 {
		t.Fatalf("阈值为负是非法数据，本轮不该提醒：发送=%d", got)
	}
	// 非法值同轮被默认值写入覆盖（<=0 一律重写）。
	if got := h.row(t, "zero").QuietSeconds; got != 300 {
		t.Fatalf("空阈值应被默认值写入补成 300，got %d", got)
	}
	if got := h.row(t, "neg").QuietSeconds; got != 300 {
		t.Fatalf("负阈值应被默认值写入补成 300（旧规则只认 =0，会永远卡住），got %d", got)
	}

	// 下一轮：阈值已合法、活动时间远超阈值 → 照常提醒（等节点写入后再判）。
	runSweepOnce(t, BuiltinDefaultFlow())
	if got := h.sentTo("zero"); got != 1 {
		t.Fatalf("默认值写入后满阈值应提醒 1 次：发送=%d", got)
	}
	if got := h.sentTo("neg"); got != 1 {
		t.Fatalf("默认值写入后满阈值应提醒 1 次：发送=%d", got)
	}
}

// TestBuiltinFlowQuietDefaultWriteOnlyWhenUnset：外接默认值只在表里阈值非法
// （<=0/空）时写入；表里已有合法值一律不动（不覆盖用户/前次写入的阈值）。
func TestBuiltinFlowQuietDefaultWriteOnlyWhenUnset(t *testing.T) {
	h := newQuietHarness(t)
	now := time.Now().Unix()
	h.sh.EnsureNodeForHost("opencode", "h1", "kept", nil)
	h.sh.EnsureNodeForHost("opencode", "h1", "unset", nil)
	h.sh.EnsureNodeForHost("opencode", "h1", "neg", nil)
	h.seed("kept", "State;QuietSeconds;LastValidAt;ReminderedCount;LastRemindedAt", fmt.Sprintf("working;7;%d;0;0", now))
	h.seed("unset", "State;QuietSeconds;LastValidAt;ReminderedCount;LastRemindedAt", fmt.Sprintf("working;0;%d;0;0", now))
	h.seed("neg", "State;QuietSeconds;LastValidAt;ReminderedCount;LastRemindedAt", fmt.Sprintf("working;-5;%d;0;0", now))

	runSweepOnce(t, BuiltinDefaultFlow())
	if got := h.row(t, "kept").QuietSeconds; got != 7 {
		t.Fatalf("表里已有合法阈值（7）不该被默认值覆盖，got %d", got)
	}
	if got := h.row(t, "unset").QuietSeconds; got != 300 {
		t.Fatalf("空阈值应被默认值补成 300，got %d", got)
	}
	if got := h.row(t, "neg").QuietSeconds; got != 300 {
		t.Fatalf("负阈值应被默认值补成 300，got %d", got)
	}
	if got := h.sentTo("kept") + h.sentTo("unset") + h.sentTo("neg"); got != 0 {
		t.Fatalf("三行都刚活动过，不该提醒：发送=%d", got)
	}
}

// TestBuiltinFlowQuietGatesReadDerivedFields 钉住画布接线：两道门都判派生
// 字段——静默门（判断静默达标）判 quietDue，截止前置门（判断静默截止）判
// quietDeadlineDue；阈值外接线（in:value:0:3 / 0:5 / 0:0）全部摘掉，
// 「取静默阈值」节点已无消费方、从画布删除（首次写入由「判断静默未设 +
// 静默默认值 + 设默认静默 300 秒」直接完成，不经过它）。
func TestBuiltinFlowQuietGatesReadDerivedFields(t *testing.T) {
	var doc struct {
		Nodes []struct {
			ID   string `json:"id"`
			Data struct {
				Nickname string            `json:"nickname"`
				Values   map[string]string `json:"values"`
			} `json:"data"`
		} `json:"nodes"`
		Edges []struct {
			Source       string `json:"source"`
			Target       string `json:"target"`
			TargetHandle string `json:"targetHandle"`
		} `json:"edges"`
	}
	if err := json.Unmarshal(BuiltinDefaultFlow(), &doc); err != nil {
		t.Fatalf("flow unmarshal: %v", err)
	}
	const gateNode = "center/internal/nodelogic/condition.go#Condition#9"
	const unsetNode = "center/internal/nodelogic/condition.go#Condition#14"
	const deadlineNode = "center/internal/nodelogic/condition.go#Condition#34"
	const extractNode = "center/internal/nodelogic/extract.go#Extract"

	rules := map[string]string{}
	seen := map[string]bool{}
	for _, n := range doc.Nodes {
		rules[n.Data.Nickname] = n.Data.Values["rules"]
		seen[n.ID] = true
	}
	gate := rules["判断静默达标"]
	if !strings.Contains(gate, `"quietDue"`) {
		t.Fatalf("静默门必须判派生字段 quietDue，rules=%s", gate)
	}
	for _, gone := range []string{"LastActivityAgo", "sinceLastRemindSec"} {
		if strings.Contains(gate, gone) {
			t.Fatalf("静默门的 %s 比较应已由 quietDue 取代，rules=%s", gone, gate)
		}
	}
	deadline := rules["判断静默截止"]
	if !strings.Contains(deadline, `"quietDeadlineDue"`) {
		t.Fatalf("截止前置门必须判派生字段 quietDeadlineDue，rules=%s", deadline)
	}
	if strings.Contains(deadline, "LastActivityAgo") {
		t.Fatalf("截止前置门的活动时间比较应已由 quietDeadlineDue 取代，rules=%s", deadline)
	}
	if strings.Contains(deadline, `"value":""`) {
		t.Fatalf("截止前置门不该再有留空的比较值（= 外接输入口），rules=%s", deadline)
	}
	unset := rules["判断静默未设"]
	for _, want := range []string{`"op":"<="`, `"op":"empty"`, `"match":"any"`} {
		if !strings.Contains(unset, want) {
			t.Fatalf("静默未设必须覆盖 <=0 与空值（%s），rules=%s", want, unset)
		}
	}
	if seen[extractNode] {
		t.Fatal("「取静默阈值」已无消费方，必须从画布上删除")
	}
	for _, e := range doc.Edges {
		if (e.Target == gateNode || e.Target == deadlineNode || e.Target == unsetNode) &&
			strings.HasPrefix(e.TargetHandle, "in:value:") {
			t.Fatalf("静默链的阈值外接线必须摘掉：%s → %s", e.Source, e.TargetHandle)
		}
	}
}

// TestBuiltinFlowQuietRulesSemantics 直接按出厂画布的规则文本判：静默未设
// 命中 <=0 与缺失（空），合法值不命中；静默门命中 quietDue=true，未到期走
// 其他出口。
func TestBuiltinFlowQuietRulesSemantics(t *testing.T) {
	unsetRules := canvasRulesOf(t, "判断静默未设")
	for _, tc := range []struct {
		name   string
		packet map[string]any
		want   bool
	}{
		{"零阈值", map[string]any{"QuietSeconds": 0}, true},
		{"负阈值", map[string]any{"QuietSeconds": -5}, true},
		{"缺字段（空值）", map[string]any{"State": "working"}, true},
		{"合法阈值", map[string]any{"QuietSeconds": 300}, false},
	} {
		t.Run("静默未设/"+tc.name, func(t *testing.T) {
			out := nodelogic.Condition(tc.packet, unsetRules)
			if hit := out["matched"] == "quietUnset"; hit != tc.want {
				t.Fatalf("quietUnset 命中=%v, want %v（packet=%v）", hit, tc.want, tc.packet)
			}
		})
	}

	gateRules := canvasRulesOf(t, "判断静默达标")
	due := map[string]any{"State": "working", "Freezing": 0, "ReminderedCount": 0, "quietDue": true}
	if out := nodelogic.Condition(due, gateRules); out["matched"] != "quietReached" {
		t.Fatalf("quietDue=true 应命中静默门，got %v", out["matched"])
	}
	notDue := map[string]any{"State": "working", "Freezing": 0, "ReminderedCount": 0, "quietDue": false}
	if out := nodelogic.Condition(notDue, gateRules); out["matched"] != "other" {
		t.Fatalf("quietDue=false 不该命中静默门，got %v", out["matched"])
	}
}

// TestBuiltinFlowQuietDeadlineRulesSemantics 直接按出厂画布的规则文本判截止
// 前置门：只认该行派生的 quietDeadlineDue（活动时间满本行阈值即到点，与提醒
// 冷却无关——冷却由静默门 quietDue 把关）；缺派生字段（非法阈值行）不执行，
// 且不靠任何外接值兜底（留空比较值在旧形态会被整条跳过 = 无条件放行）。
func TestBuiltinFlowQuietDeadlineRulesSemantics(t *testing.T) {
	deadlineRules := canvasRulesOf(t, "判断静默截止")
	for _, tc := range []struct {
		name   string
		packet map[string]any
		want   bool
	}{
		{"活动满本行阈值", map[string]any{"Freezing": 0, "ReminderedCount": 0, "quietDeadlineDue": true}, true},
		{"活动未满本行阈值", map[string]any{"Freezing": 0, "ReminderedCount": 0, "quietDeadlineDue": false}, false},
		{"提醒冷却未到仍是截止到点（不含冷却）",
			map[string]any{"Freezing": 0, "ReminderedCount": 0, "quietDeadlineDue": true, "quietDue": false}, true},
		{"缺派生字段（非法阈值行）不执行", map[string]any{"Freezing": 0, "ReminderedCount": 0}, false},
		{"缺派生字段也不靠外接兜底", map[string]any{"LastActivityAgo": 100000, "Freezing": 0, "ReminderedCount": 0}, false},
		{"冷冻中不执行", map[string]any{"Freezing": 5, "ReminderedCount": 0, "quietDeadlineDue": true}, false},
		{"超提醒上限不执行", map[string]any{"Freezing": 0, "ReminderedCount": 10, "quietDeadlineDue": true}, false},
	} {
		t.Run("静默截止/"+tc.name, func(t *testing.T) {
			out := nodelogic.Condition(tc.packet, deadlineRules)
			if hit := out["matched"] == "deadlinePassed"; hit != tc.want {
				t.Fatalf("deadlinePassed 命中=%v, want %v（packet=%v）", hit, tc.want, tc.packet)
			}
		})
	}
}

// TestBuiltinFlowQuietDeadlineUsesRowThreshold 截止前置门按「该行自己的」阈值
// 判：大阈值行在前、小阈值行在后（旧形态下截止门读的是上一行 Extract 留在同
// 拍外接口里的阈值，会把小阈值行的截止误判为未到——静默门根本不入队，漏提
// 醒）；两侧都按各自的 QuietSeconds 判，互不带偏。
func TestBuiltinFlowQuietDeadlineUsesRowThreshold(t *testing.T) {
	h := newQuietHarness(t)
	now := time.Now().Unix()
	h.sh.EnsureNodeForHost("opencode", "h1", "PC", nil)
	h.sh.EnsureNodeForHost("opencode", "h1", "P", nil)
	h.seed("PC", "State;QuietSeconds;LastValidAt;ReminderedCount;LastRemindedAt", fmt.Sprintf("working;300;%d;0;0", now-10))
	h.seed("P", "State;QuietSeconds;LastValidAt;ReminderedCount;LastRemindedAt", fmt.Sprintf("working;5;%d;0;0", now-10))

	runSweepOnce(t, BuiltinDefaultFlow())
	if got := h.sentTo("P"); got != 1 {
		t.Fatalf("P 按自己的 5 秒阈值应提醒 1 次（截止门读到邻行的 300 秒？）：发送=%d", got)
	}
	if got := h.sentTo("PC"); got != 0 {
		t.Fatalf("PC 的 300 秒还没到，不该被提醒：发送=%d", got)
	}

	// 下一轮：PC 的活动时间拨旧 → 只有 PC 按自己的 300 秒到期（P 在冷却内）。
	h.sh.SetLastActivityAt("PC", now-400)
	runSweepOnce(t, BuiltinDefaultFlow())
	if got := h.sentTo("P"); got != 1 {
		t.Fatalf("P 的提醒冷却未满，不该重复提醒：发送=%d", got)
	}
	if got := h.sentTo("PC"); got != 1 {
		t.Fatalf("PC 满自己的 300 秒阈值应提醒 1 次：发送=%d", got)
	}
}

// canvasRulesOf 从出厂画布取一个 Condition 实例的规则文本（按节点昵称）。
func canvasRulesOf(t *testing.T, nickname string) string {
	t.Helper()
	var doc struct {
		Nodes []struct {
			Data struct {
				Nickname string            `json:"nickname"`
				Values   map[string]string `json:"values"`
			} `json:"data"`
		} `json:"nodes"`
	}
	if err := json.Unmarshal(BuiltinDefaultFlow(), &doc); err != nil {
		t.Fatalf("flow unmarshal: %v", err)
	}
	for _, n := range doc.Nodes {
		if n.Data.Nickname == nickname {
			return n.Data.Values["rules"]
		}
	}
	t.Fatalf("出厂画布缺少「%s」节点", nickname)
	return ""
}
