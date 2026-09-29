package nodelogic

import (
	"strings"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// fakeReporter 收集 AppendDecision 上报，供断言。
type fakeReporter struct {
	kinds []string
	texts []string
}

func (f *fakeReporter) AppendDecision(agent, sessionID, kind, text string) {
	f.kinds = append(f.kinds, kind)
	f.texts = append(f.texts, text)
}

// Test数组包进Map节点上报类型不匹配：数组直传后，map 类节点收到数组包不再
// 静默无效——packetMap 会向 debug console 上报 node_type_mismatch。
func Test数组包进Map节点上报类型不匹配(t *testing.T) {
	fr := &fakeReporter{}
	base.SetReporter(fr)
	defer base.SetReporter(nil)
	base.SetRuntime(&base.Runtime{})
	defer base.SetRuntime(nil)

	out := Condition(packetMap(base.NodeContext{
		Name:   "Condition",
		Packet: []any{"a", "b"},
	}), `[{"name":"r","match":"all","conds":[{"field":"State","op":"=","value":"working"}]}]`)
	if out["matched"] != "other" {
		t.Fatalf("数组包应按空包处理走 other: %v", out["matched"])
	}
	if len(fr.kinds) != 1 || fr.kinds[0] != "node_type_mismatch" {
		t.Fatalf("应上报一次类型不匹配: %v", fr.kinds)
	}
	if !strings.Contains(fr.texts[0], "Condition") {
		t.Fatalf("上报应带节点名: %q", fr.texts[0])
	}

	// 正常 map 包：不上报。
	fr.kinds = nil
	_ = packetMap(base.NodeContext{Name: "Condition", Packet: map[string]any{"State": "working"}})
	if len(fr.kinds) != 0 {
		t.Fatalf("map 包不应上报: %v", fr.kinds)
	}
}
