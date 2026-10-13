package nodelogic

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// Test循环继续IncrementsCount 未达条件：继续出口带 循环次数+1，跳出为 nil。
// loopGate 是循环容器的内部门槛实现（面板上没有 Loop 节点类型）。
func Test循环继续IncrementsCount(t *testing.T) {
	out := loopGate(map[string]any{"sessionID": "S1", "loopCount": 1}, "10",
		`{"field":"NotFoundStreak","op":">=","value":"3"}`)
	if out["continue"] == nil || out["break"] != nil {
		t.Fatalf("应走 继续: %v / %v", out["continue"], out["break"])
	}
	pkt := out["continue"].(map[string]any)
	if pkt["loopCount"] != 2 {
		t.Fatalf("循环次数 = %v, want 2", pkt["loopCount"])
	}
	if pkt["sessionID"] != "S1" {
		t.Fatalf("透传丢失: %v", pkt)
	}
}

// Test循环CountCondition 按次数跳出（用户语义：计数够了就不再执行）。
func Test循环CountCondition(t *testing.T) {
	out := loopGate(map[string]any{"loopCount": 3}, "10",
		`{"field":"loopCount","op":">=","value":"3"}`)
	if out["break"] == nil || out["continue"] != nil {
		t.Fatal("循环次数>=3 应跳出")
	}
}

// Test循环StateCondition 按状态跳出（用户语义：查到 working 就不再执行）。
func Test循环StateCondition(t *testing.T) {
	cond := `{"field":"State","op":"=","value":"working;subsession_working"}`
	out := loopGate(map[string]any{"State": "working", "loopCount": 1}, "10", cond)
	if out["break"] == nil {
		t.Fatal("State=working 应跳出")
	}
	out = loopGate(map[string]any{"State": "subsession_working", "loopCount": 1}, "10", cond)
	if out["break"] == nil {
		t.Fatal("State=subsession_working（多候选）应跳出")
	}
	out = loopGate(map[string]any{"State": "deleted", "loopCount": 1}, "10", cond)
	if out["continue"] == nil {
		t.Fatal("State=deleted 未命中应继续")
	}
}

// Test循环Fuse 次数保险丝：条件永不满足，达到最大循环强制跳出。
func Test循环Fuse(t *testing.T) {
	out := loopGate(map[string]any{"loopCount": 10}, "10", "")
	if out["break"] == nil {
		t.Fatal("达到最大循环应强制跳出")
	}
	out = loopGate(map[string]any{"loopCount": 9}, "10", "")
	if out["continue"] == nil {
		t.Fatal("9 < 10 应继续")
	}
}

// Test循环EmptyConditionBadJSON 条件留空/非法 JSON = 只靠保险丝。
func Test循环EmptyConditionBadJSON(t *testing.T) {
	out := loopGate(map[string]any{"loopCount": 0}, "5", "")
	if out["continue"] == nil {
		t.Fatal("留空条件应靠保险丝继续")
	}
	out = loopGate(map[string]any{"loopCount": 0}, "5", "not-json")
	if out["continue"] == nil {
		t.Fatal("非法 JSON 应靠保险丝继续")
	}
}

// Test循环NoCount 包里无循环次数 = 从 0 起。
func Test循环NoCount(t *testing.T) {
	out := loopGate(map[string]any{"sessionID": "S1"}, "10", "")
	pkt := out["continue"].(map[string]any)
	if pkt["loopCount"] != 1 {
		t.Fatalf("首次经过应计 1: %v", pkt["loopCount"])
	}
}

// Test循环RunnerDispatch 锁死引擎分发：循环容器在入口以 "Loop" 名字调用门槛，
// 最大循环 / 跳出条件 配置按名取到（画布无 Loop 节点类型，这个名字是内部契约）。
func Test循环RunnerDispatch(t *testing.T) {
	out, err := runNode(base.NodeContext{
		ID:   "test#Loop",
		Name: "Loop",
		Values: map[string]string{
			"maxLoops":       "10",
			"breakCondition": `{"field":"NotFoundStreak","op":">=","value":"3"}`,
		},
		Packet: map[string]any{"NotFoundStreak": 3, "loopCount": 2},
	})
	if err != nil {
		t.Fatalf("runNode: %v", err)
	}
	m, _ := out.(map[string]any)
	if m["break"] == nil {
		t.Fatal("NotFoundStreak>=3 应跳出")
	}
}

// SetUpEngineRuntime 供延迟/循环引擎级测试装配 runtime（空 sheet 即可）。
func SetUpEngineRuntime(t *testing.T) {
	t.Helper()
	base.SetRuntime(&base.Runtime{Sheet: sheet.New(5, nil)})
	t.Cleanup(func() { base.SetRuntime(nil) })
}
