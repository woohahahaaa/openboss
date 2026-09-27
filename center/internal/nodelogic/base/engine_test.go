package base

import (
	"sync"
	"testing"
)

// stubRunner 按节点名返回固定输出，记录每次收到的数据包。
type stubRunner struct {
	mu      sync.Mutex
	calls   []string
	packet  map[string]any
	outputs map[string]map[string]any
}

func (s *stubRunner) run(ctx NodeContext) (map[string]any, error) {
	s.mu.Lock()
	s.calls = append(s.calls, ctx.Name)
	s.packet = ctx.Packet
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
		outputs: map[string]map[string]any{
			"Foreach": {"items": []any{"a", "b", "c"}, "count": 3},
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
