package base

import (
	"strings"
	"testing"
)

// triggerScopeNode 造一个触发器容器节点（type=foreach + data.node 角色字段）。
func triggerScopeNode(id, kind string, period string, children ...string) map[string]any {
	data := map[string]any{
		"title":    "Trigger: " + kind,
		"children": children,
		"node": map[string]any{
			"id":          "triggerscope.go#Trigger" + kind,
			"name":        "Trigger: " + kind,
			"role":        "trigger",
			"triggerKind": kind,
		},
	}
	if period != "" {
		data["node"].(map[string]any)["periodParam"] = "periodSeconds"
		data["values"] = map[string]any{"periodSeconds": period}
	}
	return map[string]any{
		"id":       id,
		"type":     "foreach",
		"position": map[string]any{"x": 0, "y": 0},
		"data":     data,
	}
}

// TestTriggerScopeTimerFiresRootsWithoutFakeData：Timer 触发器容器按角色 +
// periodSeconds 被识别（Timers/HasTimerPeriod/RunTimer）；点火 = 运行容器内部
// 的根成员，根拿到空包（不给任何业务字段），输出照常沿边下发。
func TestTriggerScopeTimerFiresRootsWithoutFakeData(t *testing.T) {
	flow := `{"nodes":[
		{"id":"trig","type":"foreach","position":{"x":0,"y":0},"data":{
			"title":"Trigger: Timer",
			"node":{"id":"triggerscope.go#TriggerTimer","name":"Trigger: Timer","role":"trigger","triggerKind":"timer","periodParam":"periodSeconds"},
			"values":{"periodSeconds":"5"},
			"children":["a","b"]}},
		{"id":"a","type":"function","position":{"x":1,"y":0},"data":{"node":{"id":"a","name":"根A"},"values":{}}},
		{"id":"b","type":"function","position":{"x":2,"y":0},"data":{"node":{"id":"b","name":"下游B"},"values":{}}}
	],"edges":[
		{"id":"e1","source":"a","target":"b","sourceHandle":"out","targetHandle":"in:data"}
	]}`
	SetRuntime(&Runtime{})
	defer SetRuntime(nil)
	st := &stubRunner{outputs: map[string]any{"根A": map[string]any{"x": 1}}}
	eng, err := NewEngine([]byte(flow), st.run)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if got := eng.Timers(); len(got) != 1 || got[0].ID != "trig" || got[0].PeriodSec != 5 {
		t.Fatalf("Timers() = %+v，want trig/5s", got)
	}
	if !eng.HasTimerPeriod("5") || eng.HasTimerPeriod("30") {
		t.Fatalf("HasTimerPeriod 识别错误")
	}
	if err := eng.RunTimer("trig", nil); err != nil {
		t.Fatalf("RunTimer: %v", err)
	}
	if got := st.packets["根A"]; got != nil {
		t.Fatalf("Timer 点火不得给根塞业务字段: %#v", got)
	}
	if _, ok := st.packets["下游B"].(map[string]any); !ok {
		t.Fatalf("根的输出应沿边下发: %#v", st.packets["下游B"])
	}
}

// TestTriggerScopeEventContextOnlyForEyeEventInfo：事件点火把事件包作为本次
// 运行的上下文包——只有 Eye Event Info 读到它并输出；同一个 Scope 的其它根
// 拿到的是空包（不是「给每个节点塞数据」）。
func TestTriggerScopeEventContextOnlyForEyeEventInfo(t *testing.T) {
	flow := `{"nodes":[
		{"id":"trig","type":"foreach","position":{"x":0,"y":0},"data":{
			"title":"Trigger: Eye Event",
			"node":{"id":"triggerscope.go#TriggerEyeEvent","name":"Trigger: Eye Event","role":"trigger","triggerKind":"event"},
			"children":["info","other","work"]}},
		{"id":"info","type":"function","position":{"x":1,"y":0},"data":{"node":{"id":"info","name":"Eye Event Info"},"values":{}}},
		{"id":"other","type":"function","position":{"x":1,"y":1},"data":{"node":{"id":"other","name":"另一个根"},"values":{}}},
		{"id":"work","type":"function","position":{"x":2,"y":0},"data":{"node":{"id":"work","name":"下游"},"values":{}}}
	],"edges":[
		{"id":"e1","source":"info","target":"work","sourceHandle":"out","targetHandle":"in:data"}
	]}`
	SetRuntime(&Runtime{})
	defer SetRuntime(nil)
	st := &stubRunner{}
	eng, err := NewEngine([]byte(flow), st.run)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	event := map[string]any{"eventType": "user_text_input", "sessionID": "s1"}
	if err := eng.Run(event); err != nil {
		t.Fatalf("Run: %v", err)
	}
	info, _ := st.packets["Eye Event Info"].(map[string]any)
	if info == nil || info["sessionID"] != "s1" || info["eventType"] != "user_text_input" {
		t.Fatalf("Eye Event Info 应收到事件包，got %#v", st.packets["Eye Event Info"])
	}
	if got := st.packets["另一个根"]; got != nil {
		t.Fatalf("事件包只交给 Eye Event Info，其它根必须拿空包: %#v", got)
	}
	work, _ := st.packets["下游"].(map[string]any)
	if work == nil || work["sessionID"] != "s1" {
		t.Fatalf("Eye Event Info 的输出应沿边下发，got %#v", st.packets["下游"])
	}
}

// TestTriggerScopePortsAreGroupLike：触发器容器的额外输入/输出端口与普通编组
// 同义——外部常量经输入口落到成员的外接输入口；成员的产出经输出口直达外部。
func TestTriggerScopePortsAreGroupLike(t *testing.T) {
	flow := `{"nodes":[
		{"id":"cst","type":"function","position":{"x":-1,"y":0},"data":{"node":{"id":"cst","name":"Constant"},"values":{"value":"7"}}},
		{"id":"trig","type":"foreach","position":{"x":0,"y":0},"data":{
			"title":"Trigger: Timer",
			"node":{"id":"triggerscope.go#TriggerTimer","name":"Trigger: Timer","role":"trigger","triggerKind":"timer","periodParam":"periodSeconds"},
			"values":{"periodSeconds":"1"},
			"children":["mem"]}},
		{"id":"pin","type":"group-input","position":{"x":0,"y":1},"data":{"portOf":"trig","dir":"in","label":"值"}},
		{"id":"pout","type":"group-output","position":{"x":0,"y":2},"data":{"portOf":"trig","dir":"out","label":"结果"}},
		{"id":"mem","type":"function","position":{"x":1,"y":0},"data":{"node":{"id":"mem","name":"成员"},"values":{}}},
		{"id":"sink","type":"function","position":{"x":2,"y":0},"data":{"node":{"id":"sink","name":"外部下游"},"values":{}}}
	],"edges":[
		{"id":"e1","source":"cst","target":"trig","sourceHandle":"out","targetHandle":"gin:pin"},
		{"id":"e2","source":"pin","target":"mem","sourceHandle":"o","targetHandle":"in:值"},
		{"id":"e3","source":"mem","target":"pout","sourceHandle":"out","targetHandle":"i"},
		{"id":"e4","source":"trig","target":"sink","sourceHandle":"gout:pout","targetHandle":"in:data"}
	]}`
	SetRuntime(&Runtime{})
	defer SetRuntime(nil)
	st := &stubRunner{outputs: map[string]any{
		"Constant": map[string]any{"value": "7"},
		"成员":       map[string]any{"buffered": true},
	}}
	eng, err := NewEngine([]byte(flow), st.run)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.RunTimer("trig", nil); err != nil {
		t.Fatalf("RunTimer: %v", err)
	}
	if got := st.packets["成员"]; got != nil {
		t.Fatalf("成员的 data 输入仍应是空包（常量走外接口）: %#v", got)
	}
	if aux := st.aux["成员"]; aux == nil || aux["值"] == nil {
		t.Fatalf("输入口应把外部常量落到成员 aux(in:值): %#v", st.aux)
	}
	if got := st.packets["外部下游"]; got == nil {
		t.Fatalf("输出口应把成员产出直达外部下游")
	}
}

// TestTriggerScopeOutsideNeverRuns：不在任何触发器内的节点永远不执行——
// 顶层散节点 + 普通编组不构成入口，Run/RunPollResult 明确报缺触发器。
func TestTriggerScopeOutsideNeverRuns(t *testing.T) {
	flow := `{"nodes":[
		{"id":"loose","type":"function","position":{"x":0,"y":0},"data":{"node":{"id":"loose","name":"顶层散节点"},"values":{}}},
		{"id":"g1","type":"group","position":{"x":1,"y":0},"data":{"title":"普通编组","children":["in1"]}},
		{"id":"in1","type":"function","position":{"x":1,"y":1},"data":{"node":{"id":"in1","name":"组内节点"},"values":{}}}
	],"edges":[
		{"id":"e1","source":"loose","target":"in1","sourceHandle":"out","targetHandle":"in:data"}
	]}`
	SetRuntime(&Runtime{})
	defer SetRuntime(nil)
	st := &stubRunner{}
	eng, err := NewEngine([]byte(flow), st.run)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.Run(map[string]any{"sessionID": "s1"}); err == nil {
		t.Fatal("没有事件触发器时 Run 应报错")
	}
	if err := eng.RunPollResult(map[string]any{}); err == nil {
		t.Fatal("没有 30s 触发器时 RunPollResult 应报错")
	}
	if len(st.calls) != 0 {
		t.Fatalf("触发器和数据源之外不该执行任何节点: %v", st.calls)
	}
}

// TestTriggerScopeRejectsWrongFire：RunTimer 不接受非 Timer 触发器；事件包
// 不流向 Timer 容器。
func TestTriggerScopeRejectsWrongFire(t *testing.T) {
	flow := `{"nodes":[
		{"id":"trig","type":"foreach","position":{"x":0,"y":0},"data":{
			"title":"Trigger: Eye Event",
			"node":{"id":"triggerscope.go#TriggerEyeEvent","name":"Trigger: Eye Event","role":"trigger","triggerKind":"event"},
			"children":["a"]}},
		{"id":"a","type":"function","position":{"x":1,"y":0},"data":{"node":{"id":"a","name":"成员"},"values":{}}}
	],"edges":[]}`
	SetRuntime(&Runtime{})
	defer SetRuntime(nil)
	st := &stubRunner{}
	eng, err := NewEngine([]byte(flow), st.run)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.RunTimer("trig", nil); err == nil || !strings.Contains(err.Error(), "不是 Timer") {
		t.Fatalf("RunTimer(事件触发器) = %v，want 明确拒绝", err)
	}
	if len(st.calls) != 0 {
		t.Fatalf("拒绝的点火不应执行任何节点: %v", st.calls)
	}
}
