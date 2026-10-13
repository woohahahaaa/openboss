// 出厂画布「终态宽限秒数」的不变量与行为：常量节点 value 直接携带字面量，
// 改这个字面量就改变扫表链的剔除行为。
package topologystore

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// sweepGraceConstant 出厂扫表链的「终态宽限秒数」常量节点。
const sweepGraceConstant = "center/internal/nodelogic/constant.go#Constant#29"

// TestBuiltinFlowSweepGraceLiteral 出厂画布的终态宽限秒数是常量节点上的
// 字面量 300：画布上的参数一律按普通值处理；引擎能干净地构建这份画布。
func TestBuiltinFlowSweepGraceLiteral(t *testing.T) {
	var doc struct {
		Nodes []struct {
			ID   string `json:"id"`
			Data struct {
				CustomTitle string                     `json:"customTitle"`
				Values      map[string]json.RawMessage `json:"values"`
			} `json:"data"`
		} `json:"nodes"`
	}
	flow := BuiltinDefaultFlow()
	if err := json.Unmarshal(flow, &doc); err != nil {
		t.Fatalf("flow unmarshal: %v", err)
	}
	byID := map[string]int{}
	for i, n := range doc.Nodes {
		byID[n.ID] = i
	}
	ni, ok := byID[sweepGraceConstant]
	if !ok {
		t.Fatalf("出厂画布缺少节点 %s", sweepGraceConstant)
	}
	var value string
	if err := json.Unmarshal(doc.Nodes[ni].Data.Values["value"], &value); err != nil {
		t.Fatalf("%s 的 value 不是字面量: %v", sweepGraceConstant, err)
	}
	if value != "300" {
		t.Fatalf("%s 的 value = %q, want 300", sweepGraceConstant, value)
	}
	if got := doc.Nodes[ni].Data.CustomTitle; got != "终态宽限秒数" {
		t.Fatalf("常量标题 = %q, want 终态宽限秒数", got)
	}
	if _, err := base.NewEngine(flow, nodelogic.NodeRunner); err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
}

// TestBuiltinFlowGraceLiteralDrivesEviction 终态宽限秒数由常量节点的字面量
// 提供：出厂 300 → 静默 400s 的行被剔除；改成 60 → 静默 100s 的行也被剔除；
// 改成 1000 → 静默 400s 的行保留。改的是常量字面量。
func TestBuiltinFlowGraceLiteralDrivesEviction(t *testing.T) {
	sh := newGraceSheet(t)
	now := time.Now().Unix()
	mk := func(id string, ago int64) {
		sh.EnsureNodeForHost("opencode", "h1", id, nil)
		base.EditSheet(base.SheetOption{
			Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
			WriteField: "State", NewValue: "system_error", Mode: "writeThenRead",
		})
		sh.SetLastActivityAt(id, now-ago)
	}
	mk("A", 100)
	mk("B", 400)

	// 出厂字面量 300：100s 的行留着，400s 的行被剔。
	runSweepOnce(t, BuiltinDefaultFlow())
	if _, ok := sh.Find("A"); !ok {
		t.Fatal("静默 100s 的行在宽限 300s 下被误删（常量字面量没被内部条件读到？）")
	}
	if _, ok := sh.Find("B"); ok {
		t.Fatal("静默 400s 的行没被剔除")
	}

	// 常量改成 60：A（静默 100s）应被剔除——改的是常量节点的字面量。
	runSweepOnce(t, withNodeValue(t, BuiltinDefaultFlow(), sweepGraceConstant, "value", "60"))
	if _, ok := sh.Find("A"); ok {
		t.Fatal("宽限常量改成 60 后，静默 100s 的行没被剔除")
	}

	// 常量改成 1000：新的静默 400s 行保留（同一份画布只差字面量）。
	mk("C", 400)
	runSweepOnce(t, withNodeValue(t, BuiltinDefaultFlow(), sweepGraceConstant, "value", "1000"))
	if _, ok := sh.Find("C"); !ok {
		t.Fatal("宽限常量改成 1000 后，静默 400s 的行被误删")
	}
}
