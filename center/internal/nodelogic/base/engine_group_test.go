package base

import (
	"strings"
	"testing"
)

// TestGroupBoundaryEdgesExecutable：编组边界边（组卡片 gin:/gout: 口）在
// NewEngine 里被解析成「外部节点 ↔ 组内成员」的直达边——编组后的子流程从
// 外部接线照样执行，而不是被静默丢弃。
func TestGroupBoundaryEdgesExecutable(t *testing.T) {
	flow := `{"nodes":[
		{"id":"src","type":"function","data":{"node":{"id":"src","name":"上游"},"values":{}}},
		{"id":"g1","type":"group","data":{"title":"编组1","children":["mid"]}},
		{"id":"mid","type":"function","data":{"node":{"id":"mid","name":"组内成员"},"values":{}}},
		{"id":"port-in-1","type":"group-input","data":{"portOf":"g1","dir":"in","label":"data"}},
		{"id":"port-out-1","type":"group-output","data":{"portOf":"g1","dir":"out","label":"output 0"}},
		{"id":"dst","type":"function","data":{"node":{"id":"dst","name":"下游"},"values":{}}}
	],"edges":[
		{"id":"e1","source":"src","target":"g1","sourceHandle":"out","targetHandle":"gin:port-in-1"},
		{"id":"e2","source":"port-in-1","target":"mid","sourceHandle":"o","targetHandle":"in:data"},
		{"id":"e3","source":"mid","target":"port-out-1","sourceHandle":"out","targetHandle":"i"},
		{"id":"e4","source":"g1","target":"dst","sourceHandle":"gout:port-out-1","targetHandle":"in:data"}
	]}`
	SetRuntime(&Runtime{})
	defer SetRuntime(nil)
	st := &stubRunner{}
	eng, err := NewEngine([]byte(flow), st.run)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.runFrom("src", map[string]any{"sessionID": "s1"}); err != nil {
		t.Fatalf("runFrom: %v", err)
	}
	for _, want := range []string{"上游", "组内成员", "下游"} {
		if !strings.Contains(strings.Join(st.calls, ","), want) {
			t.Errorf("编组边界边未执行：节点 %q 没有收到数据（calls=%v）", want, st.calls)
		}
	}
}

// TestDeprecatedNodeSkipped：data.deprecated 的节点（对应函数已被删除的
// 历史残留）构建时跳过，其余链路照常执行，且出现在 Deprecated() 列表里。
func TestDeprecatedNodeSkipped(t *testing.T) {
	flow := `{"nodes":[
		{"id":"t1","type":"function","data":{"node":{"id":"t1","name":"Timer"},"values":{"periodSeconds":"5"}}},
		{"id":"old","type":"function","data":{"node":{"id":"old","name":"已删除的函数"},"values":{},"deprecated":true}},
		{"id":"ok","type":"function","data":{"node":{"id":"ok","name":"幸存节点"},"values":{}}}
	],"edges":[
		{"id":"e1","source":"t1","target":"old","sourceHandle":"out","targetHandle":"in:data"},
		{"id":"e2","source":"old","target":"ok","sourceHandle":"out","targetHandle":"in:data"},
		{"id":"e3","source":"t1","target":"ok","sourceHandle":"out","targetHandle":"in:data"}
	]}`
	SetRuntime(&Runtime{})
	defer SetRuntime(nil)
	st := &stubRunner{}
	eng, err := NewEngine([]byte(flow), st.run)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if got := eng.Deprecated(); len(got) != 1 {
		t.Errorf("Deprecated() = %v，期望 1 个已废弃节点", got)
	}
	if err := eng.RunTimer("t1", nil); err != nil {
		t.Fatalf("RunTimer: %v", err)
	}
	calls := st.calls
	if strings.Contains(strings.Join(calls, ","), "已删除的函数") {
		t.Errorf("已废弃节点不应执行（calls=%v）", calls)
	}
	if !strings.Contains(strings.Join(calls, ","), "幸存节点") {
		t.Errorf("其余链路应照常执行（calls=%v）", calls)
	}
}

// TestMultipleEyeEventTriggers：画布放多个 EyeEvent 入口时各自独立起跑
// 整链，第二个不再被忽略。
func TestMultipleEyeEventTriggers(t *testing.T) {
	flow := `{"nodes":[
		{"id":"ev1","type":"function","data":{"node":{"id":"ev1","name":"EyeEvent"},"values":{}}},
		{"id":"ev2","type":"function","data":{"node":{"id":"ev2","name":"EyeEvent"},"values":{}}},
		{"id":"d1","type":"function","data":{"node":{"id":"d1","name":"链一"},"values":{}}},
		{"id":"d2","type":"function","data":{"node":{"id":"d2","name":"链二"},"values":{}}}
	],"edges":[
		{"id":"e1","source":"ev1","target":"d1","sourceHandle":"out","targetHandle":"in:data"},
		{"id":"e2","source":"ev2","target":"d2","sourceHandle":"out","targetHandle":"in:data"}
	]}`
	SetRuntime(&Runtime{})
	defer SetRuntime(nil)
	st := &stubRunner{}
	eng, err := NewEngine([]byte(flow), st.run)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.Run(map[string]any{"sessionID": "s1"}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	calls := strings.Join(st.calls, ",")
	if !strings.Contains(calls, "链一") || !strings.Contains(calls, "链二") {
		t.Errorf("两个事件入口应各自执行（calls=%v）", calls)
	}
}

// TestTimerPeriodWhitespace：periodSeconds 带空格（" 1 "）与 "1" 视为同一
// 周期——入口仲裁（HasTimerPeriod）与实际触发（Timers）不再各说各话。
func TestTimerPeriodWhitespace(t *testing.T) {
	flow := `{"nodes":[
		{"id":"t1","type":"function","data":{"node":{"id":"t1","name":"Timer"},"values":{"periodSeconds":" 1 "}}}
	],"edges":[]}`
	eng, err := NewEngine([]byte(flow), func(NodeContext) (any, error) { return nil, nil })
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if !eng.HasTimerPeriod("1") {
		t.Errorf(`periodSeconds=" 1 " 应视为周期 1`)
	}
	if len(eng.Timers()) != 1 || eng.Timers()[0].PeriodSec != 1 {
		t.Errorf("Timers() = %v，期望周期 1s", eng.Timers())
	}
}
