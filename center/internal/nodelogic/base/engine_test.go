package base

import (
	"sync"
	"testing"
)

// stubRunner 按节点名返回固定输出，记录每次收到的数据包。
type stubRunner struct {
	mu      sync.Mutex
	calls   []string
	packet  any
	packets map[string]any            // 节点名 → 最近一次收到的数据包（按名覆盖）
	aux     map[string]map[string]any // 节点名 → 最近一次收到的外接输入口
	outputs map[string]any
}

func (s *stubRunner) run(ctx NodeContext) (any, error) {
	s.mu.Lock()
	s.calls = append(s.calls, ctx.Name)
	s.packet = ctx.Packet
	if s.packets == nil {
		s.packets = map[string]any{}
	}
	s.packets[ctx.Name] = ctx.Packet
	if s.aux == nil {
		s.aux = map[string]map[string]any{}
	}
	s.aux[ctx.Name] = ctx.Aux[ctx.ID]
	out := s.outputs[ctx.Name]
	s.mu.Unlock()
	if out != nil {
		return out, nil
	}
	return ctx.Packet, nil
}

// TestDeliverForeachFanOut：逐个处理的「逐项」口把数组拆成逐元素数据包，
// 每个元素独立触发一次下游；「整包」口整包透传只触发一次。
func TestDeliverForeachFanOut(t *testing.T) {
	flow := `{"nodes":[
		{"id":"fe","type":"function","position":{"x":0,"y":0},"data":{"node":{"id":"fe","name":"Foreach"},"values":{}}},
		{"id":"each","type":"function","position":{"x":1,"y":0},"data":{"node":{"id":"each","name":"下游逐项"},"values":{}}},
		{"id":"whole","type":"function","position":{"x":1,"y":1},"data":{"node":{"id":"whole","name":"下游整包"},"values":{}}}
	],"edges":[
		{"id":"e1","source":"fe","target":"each","sourceHandle":"out:items","targetHandle":"in:data"},
		{"id":"e2","source":"fe","target":"whole","sourceHandle":"out:all","targetHandle":"in:data"}
	]}`
	st := &stubRunner{
		outputs: map[string]any{
			"Foreach": map[string]any{"items": []any{"a", "b", "c"}, "count": 3},
		},
	}
	// runFrom 要求进程级 runtime 已装配（测试给个空壳即可）。
	SetRuntime(&Runtime{})
	defer SetRuntime(nil)
	eng, err := NewEngine([]byte(flow), st.run)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.runFrom("fe", map[string]any{"sessionID": "s1"}); err != nil {
		t.Fatalf("runFrom: %v", err)
	}
	// 逐项口 3 次 + 整包口 1 次 = 下游共 4 次执行（不含 foreach 本身 1 次）。
	got := 0
	for _, c := range st.calls {
		if c == "下游逐项" {
			got++
		}
	}
	if got != 3 {
		t.Fatalf("want 3 fan-out calls, got %d (calls=%v)", got, st.calls)
	}
}

// TestDeliverArrayFanOut：数组输出直接作为数据流内容——Foreach 节点输出数组
// 本身，out:items 逐元素拆包（元素包含 item/index + 元素字段平铺）、out:all
// 整个数组原样透传（读取「命中所有」/ 查询 EYE 输出数组走同一条路径）。
func TestDeliverArrayFanOut(t *testing.T) {
	flow := `{"nodes":[
		{"id":"fe","type":"function","position":{"x":0,"y":0},"data":{"node":{"id":"fe","name":"Foreach"},"values":{}}},
		{"id":"each","type":"function","position":{"x":1,"y":0},"data":{"node":{"id":"each","name":"下游逐项"},"values":{}}},
		{"id":"whole","type":"function","position":{"x":1,"y":1},"data":{"node":{"id":"whole","name":"下游整包"},"values":{}}}
	],"edges":[
		{"id":"e1","source":"fe","target":"each","sourceHandle":"out:items","targetHandle":"in:data"},
		{"id":"e2","source":"fe","target":"whole","sourceHandle":"out:all","targetHandle":"in:data"}
	]}`
	st := &stubRunner{
		outputs: map[string]any{
			"Foreach": []any{"a", "b", "c"},
		},
	}
	SetRuntime(&Runtime{})
	defer SetRuntime(nil)
	eng, err := NewEngine([]byte(flow), st.run)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.runFrom("fe", map[string]any{"sessionID": "s1"}); err != nil {
		t.Fatalf("runFrom: %v", err)
	}
	// 逐项口 3 次 + 整包口 1 次 = 下游共 4 次执行。
	got := 0
	for _, c := range st.calls {
		if c == "下游逐项" {
			got++
		}
	}
	if got != 3 {
		t.Fatalf("want 3 fan-out calls, got %d (calls=%v)", got, st.calls)
	}
	// out:all 下游收到整个数组。
	whole, _ := st.packets["下游整包"].([]any)
	if len(whole) != 3 || whole[0] != "a" {
		t.Fatalf("整包口应收到整个数组, got %v", st.packets["下游整包"])
	}
	// 逐项元素包：item/index + 元素字段平铺。
	first, _ := st.packets["下游逐项"].(map[string]any)
	if first["item"] != "c" || first["index"] != 2 {
		t.Fatalf("元素包应为 {item, index}（末次为 c/2）: %v", first)
	}
}

// arrayItems 边界：nil / 非数组 → 空切片，逐项口不触发。
func TestArrayItemsNilSafe(t *testing.T) {
	if got := arrayItems(nil); len(got) != 0 {
		t.Fatalf("nil should be empty, got %v", got)
	}
	if got := arrayItems("not-array"); len(got) != 0 {
		t.Fatalf("string should be empty, got %v", got)
	}
	if got := arrayItems([]string{"x"}); len(got) != 1 {
		t.Fatalf("[]string should box to 1, got %v", got)
	}
}
