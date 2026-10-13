package base

import (
	"strings"
	"testing"
)

// TestLoopRepeatPortNextRound：循环容器的「下一轮」出口改由容器的
// repeatPort 输出端口表达（成员 → 端口的内边；端口只是画布上的可视接口，
// 不再有指回容器数据口的显式回边——边图上因此不成环）。行为与旧回边一致：
// 体内成员跑满 maxLoops 轮，跳出包从内置「跳出」口下发。
func TestLoopRepeatPortNextRound(t *testing.T) {
	flow := `{"nodes":[
		{"id":"t","type":"function","data":{"node":{"id":"t","name":"Timer"},"values":{"periodSeconds":"1"}}},
		{"id":"loop","type":"foreach","data":{"title":"loop","children":["body","tail"],"loopKind":true,
			"values":{"maxLoops":"3","breakCondition":""}}},
		{"id":"port-in-loop-1","type":"group-input","data":{"portOf":"loop","dir":"in","label":"数据","dataPort":true}},
		{"id":"port-out-loop-1","type":"group-output","data":{"portOf":"loop","dir":"out","label":"跳出","breakPort":true}},
		{"id":"port-out-next","type":"group-output","data":{"portOf":"loop","dir":"out","label":"下一轮","repeatPort":true}},
		{"id":"body","type":"function","data":{"node":{"id":"body","name":"Body"},"values":{}}},
		{"id":"tail","type":"function","data":{"node":{"id":"tail","name":"Tail"},"values":{}}},
		{"id":"sink","type":"function","data":{"node":{"id":"sink","name":"Sink"},"values":{}}}
	],"edges":[
		{"id":"e1","source":"t","target":"loop","sourceHandle":"out","targetHandle":"gin:port-in-loop-1"},
		{"id":"e2","source":"port-in-loop-1","target":"body","sourceHandle":"o","targetHandle":"in:data"},
		{"id":"e3","source":"body","target":"tail","sourceHandle":"out","targetHandle":"in:data"},
		{"id":"e4","source":"tail","target":"port-out-next","sourceHandle":"out","targetHandle":"i"},
		{"id":"e5","source":"loop","target":"sink","sourceHandle":"gout:port-out-loop-1","targetHandle":"in:data"}
	]}`
	SetRuntime(&Runtime{})
	defer SetRuntime(nil)
	body, rounds, sunk := 0, 0, 0
	runner := func(ctx NodeContext) (any, error) {
		switch ctx.Name {
		case "Loop": // 门槛：前 3 轮继续，之后跳出（复刻 loopGate 的 continue/break 出口）。
			rounds++
			if rounds <= 3 {
				return map[string]any{"continue": ctx.Packet, "break": nil}, nil
			}
			return map[string]any{"continue": nil, "break": ctx.Packet}, nil
		case "Body":
			body++
		case "Sink":
			sunk++
		}
		return ctx.Packet, nil
	}
	eng, err := NewEngine([]byte(flow), runner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.RunTimer("t", map[string]any{"sessionID": "s1"}); err != nil {
		t.Fatalf("RunTimer: %v", err)
	}
	if body != 3 {
		t.Fatalf("「下一轮」端口应把循环跑到 maxLoops=3，Body 跑了 %d 轮", body)
	}
	if sunk != 1 {
		t.Fatalf("跳出包应从「跳出」口下发一次，Sink 收到 %d 次", sunk)
	}
}

// TestRawGraphCycleRejected：跨卡回接在「画布原图」上就是环（执行图解析成
// 成员直达边后看不见）——引擎按前端同一口径拒绝构建。
func TestRawGraphCycleRejected(t *testing.T) {
	flow := `{"nodes":[
		{"id":"cardA","type":"group","data":{"title":"卡A","children":["a1","a2"]}},
		{"id":"cardB","type":"group","data":{"title":"卡B","children":["b1"]}},
		{"id":"a1","type":"function","data":{"node":{"id":"a1","name":"A1"},"values":{},"parent":"cardA"}},
		{"id":"a2","type":"function","data":{"node":{"id":"a2","name":"A2"},"values":{},"parent":"cardA"}},
		{"id":"b1","type":"function","data":{"node":{"id":"b1","name":"B1"},"values":{},"parent":"cardB"}},
		{"id":"L","type":"function","data":{"node":{"id":"L","name":"散节点"},"values":{}}},
		{"id":"inA1","type":"group-input","data":{"portOf":"cardA","dir":"in"}},
		{"id":"inA2","type":"group-input","data":{"portOf":"cardA","dir":"in"}},
		{"id":"outA","type":"group-output","data":{"portOf":"cardA","dir":"out"}},
		{"id":"inB","type":"group-input","data":{"portOf":"cardB","dir":"in"}},
		{"id":"outB","type":"group-output","data":{"portOf":"cardB","dir":"out"}}
	],"edges":[
		{"id":"e1","source":"inA1","target":"a1","sourceHandle":"o","targetHandle":"in:data"},
		{"id":"e2","source":"a1","target":"outA","sourceHandle":"out","targetHandle":"i"},
		{"id":"e3","source":"cardA","target":"cardB","sourceHandle":"gout:outA","targetHandle":"gin:inB"},
		{"id":"e4","source":"inB","target":"b1","sourceHandle":"o","targetHandle":"in:data"},
		{"id":"e5","source":"b1","target":"outB","sourceHandle":"out","targetHandle":"i"},
		{"id":"e6","source":"cardB","target":"L","sourceHandle":"gout:outB","targetHandle":"in:data"},
		{"id":"e7","source":"L","target":"cardA","sourceHandle":"out","targetHandle":"gin:inA2"},
		{"id":"e8","source":"inA2","target":"a2","sourceHandle":"o","targetHandle":"in:data"}
	]}`
	SetRuntime(&Runtime{})
	defer SetRuntime(nil)
	if _, err := NewEngine([]byte(flow), (&stubRunner{}).run); err == nil {
		t.Fatal("卡A→卡B→散节点→卡A 的跨卡回接环应被拒绝构建")
	} else if !strings.Contains(err.Error(), "自循环") {
		t.Fatalf("错误信息应说明自循环：%v", err)
	}
}
