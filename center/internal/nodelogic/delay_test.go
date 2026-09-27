package nodelogic

import (
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// Test延迟执行PacketsWithMarker 输出透传上游字段并带延迟标记。
func Test延迟执行PacketsWithMarker(t *testing.T) {
	out := Delay(map[string]any{"sessionID": "S1", "loopCount": 2}, "0.5")
	if out["sessionID"] != "S1" || out["loopCount"] != 2 {
		t.Fatalf("上游字段未透传: %v", out)
	}
	if out["delaySeconds"] != 0.5 {
		t.Fatalf("延迟秒 = %v, want 0.5", out["delaySeconds"])
	}
}

// Test延迟执行DefaultAndInvalid 延迟秒留空/非法回落默认 3。
func Test延迟执行DefaultAndInvalid(t *testing.T) {
	if out := Delay(map[string]any{}, ""); out["delaySeconds"] != 3.0 {
		t.Fatalf("留空应默认 3: %v", out["delaySeconds"])
	}
	if out := Delay(map[string]any{}, "abc"); out["delaySeconds"] != 3.0 {
		t.Fatalf("非法应默认 3: %v", out["delaySeconds"])
	}
	if out := Delay(map[string]any{}, "-1"); out["delaySeconds"] != 3.0 {
		t.Fatalf("负数应默认 3: %v", out["delaySeconds"])
	}
}

// Test引擎延迟投递 引擎级：延迟节点的下游在 N 秒后才执行（异步、不阻塞主链）。
func Test引擎延迟投递(t *testing.T) {
	SetUpEngineRuntime(t)
	flow := `{"nodes":[
		{"id":"timer","type":"function","position":{"x":0,"y":0},"data":{"node":{"id":"timer","name":"Timer"},"values":{"periodSeconds":"30"}}},
		{"id":"delay","type":"function","position":{"x":1,"y":0},"data":{"node":{"id":"delay","name":"Delay"},"values":{"delaySeconds":"0.15"}}},
		{"id":"sink","type":"function","position":{"x":2,"y":0},"data":{"node":{"id":"sink","name":"Extract"},"values":{}}}
	],"edges":[
		{"id":"e1","source":"timer","target":"delay","sourceHandle":"out","targetHandle":"in:data"},
		{"id":"e2","source":"delay","target":"sink","sourceHandle":"out","targetHandle":"in:data"}
	]}`
	ran := make(chan time.Time, 1)
	started := time.Now()
	runner := func(ctx base.NodeContext) (map[string]any, error) {
		if ctx.ID == "sink" {
			ran <- time.Now()
		}
		return NodeRunner(ctx)
	}
	eng, err := base.NewEngine([]byte(flow), runner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	done := make(chan error, 1)
	go func() { done <- eng.RunPollResult(map[string]any{}) }()
	// 主链应立即返回（不等延迟）。
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("RunPollResult: %v", err)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("主链被延迟节点阻塞了")
	}
	// 下游在 ≥0.15s 后才执行。
	select {
	case at := <-ran:
		if el := at.Sub(started); el < 150*time.Millisecond {
			t.Fatalf("下游过早执行: %v < 150ms", el)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("延迟后下游未执行")
	}
}
