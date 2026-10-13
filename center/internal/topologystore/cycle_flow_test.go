// 出厂画布的无环硬约束：与前端 cycle-check 同一口径（全部节点/边 + gin: 端口
// 跳转、已废弃节点不参与）对画布跑强连通分量，断言环数 == 0。
//
// 背景：3839d2b「逐条查证 EYE 收成 6 张分支卡 + 25 个新端口/内边」把分支链拆卡
// 时留下了跨卡回接（查询成功↔父级归档、查询成功↔已归档、查询出错→查不到→重查
// 循环→查询出错、查询出错↔重读查询出错计数）。前端标红这些环，引擎的执行图
// （跨组边解析成成员直达边）却看不见——两套口径都要过。
package topologystore

import (
	"encoding/json"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

type cycleDoc struct {
	Nodes []struct {
		ID   string `json:"id"`
		Type string `json:"type"`
		Data struct {
			Deprecated  bool     `json:"deprecated"`
			PortOf      string   `json:"portOf"`
			RepeatPort  bool     `json:"repeatPort"`
			BreakPort   bool     `json:"breakPort"`
			CustomTitle string   `json:"customTitle"`
			Children    []string `json:"children"`
			Parent      string   `json:"parent"`
		} `json:"data"`
	} `json:"nodes"`
	Edges []struct {
		ID           string `json:"id"`
		Source       string `json:"source"`
		SourceHandle string `json:"sourceHandle"`
		Target       string `json:"target"`
		TargetHandle string `json:"targetHandle"`
	} `json:"edges"`
}

// cycleComponents 求有向图强连通分量（Tarjan，迭代式：画布 200 节点内），
// 返回落在环上的分量（size>1 或自环）。
func cycleComponents(ids []string, adj map[string][]string) [][]string {
	index := map[string]int{}
	low := map[string]int{}
	onStack := map[string]bool{}
	var stack []string
	var comps [][]string
	counter := 0
	var strongconnect func(v string)
	strongconnect = func(v string) {
		index[v] = counter
		low[v] = counter
		counter++
		stack = append(stack, v)
		onStack[v] = true
		for _, w := range adj[v] {
			if _, ok := index[w]; !ok {
				strongconnect(w)
				if low[w] < low[v] {
					low[v] = low[w]
				}
			} else if onStack[w] && index[w] < low[v] {
				low[v] = index[w]
			}
		}
		if low[v] == index[v] {
			var comp []string
			for {
				w := stack[len(stack)-1]
				stack = stack[:len(stack)-1]
				onStack[w] = false
				comp = append(comp, w)
				if w == v {
					break
				}
			}
			selfLoop := len(comp) == 1
			if selfLoop {
				selfLoop = false
				for _, w := range adj[comp[0]] {
					if w == comp[0] {
						selfLoop = true
						break
					}
				}
			}
			if len(comp) > 1 || selfLoop {
				comps = append(comps, comp)
			}
		}
	}
	for _, id := range ids {
		if _, ok := index[id]; !ok {
			strongconnect(id)
		}
	}
	return comps
}

// canvasCycleComponents 按前端口径构图：全部节点（忽略 deprecated）+ 全部边；
// withGinJump=true 时，targetHandle 为 gin:<portId> 的边再补一跳 source→portId
// （按端口跳转口径复核——环不该只在跳转后才消失，工厂画布要求两种都零环）。
func canvasCycleComponents(t *testing.T, flow []byte, withGinJump bool) [][]string {
	t.Helper()
	var doc cycleDoc
	if err := json.Unmarshal(flow, &doc); err != nil {
		t.Fatalf("canvas parse: %v", err)
	}
	var ids []string
	alive := map[string]bool{}
	for _, n := range doc.Nodes {
		if n.Data.Deprecated {
			continue
		}
		ids = append(ids, n.ID)
		alive[n.ID] = true
	}
	adj := map[string][]string{}
	for _, e := range doc.Edges {
		if !alive[e.Source] || !alive[e.Target] {
			continue
		}
		adj[e.Source] = append(adj[e.Source], e.Target)
		if withGinJump && strings.HasPrefix(e.TargetHandle, "gin:") {
			port := strings.TrimPrefix(e.TargetHandle, "gin:")
			if alive[port] {
				adj[e.Source] = append(adj[e.Source], port)
			}
		}
	}
	return cycleComponents(ids, adj)
}

// TestBuiltinFlowNoCycles 出厂画布零环（硬约束）：全部边口径与 全部边+gin: 跳转
// 口径都必须是 0 个环分量。
func TestBuiltinFlowNoCycles(t *testing.T) {
	flow := BuiltinDefaultFlow()
	for _, tc := range []struct {
		name        string
		withGinJump bool
	}{
		{"全部边（前端口径）", false},
		{"全部边 + gin 端口跳转", true},
	} {
		if comps := canvasCycleComponents(t, flow, tc.withGinJump); len(comps) > 0 {
			for _, c := range comps {
				t.Errorf("%s：环分量 %v", tc.name, c)
			}
			t.Fatalf("%s：出厂画布环数 = %d，want 0", tc.name, len(comps))
		}
	}
}

// TestBuiltinFlowPortsAndHandlesValid 端口有效性：每条 gin:/gout: 句柄都指向
// 真实端口节点且归属对得上；每个端口节点都被至少一条边使用（循环容器的内置
// 「跳出」口允许空挂——loop-2 的跳出当前无下游）。
func TestBuiltinFlowPortsAndHandlesValid(t *testing.T) {
	var doc cycleDoc
	if err := json.Unmarshal(BuiltinDefaultFlow(), &doc); err != nil {
		t.Fatalf("canvas parse: %v", err)
	}
	byID := map[string]int{}
	for i, n := range doc.Nodes {
		byID[n.ID] = i
	}
	used := map[string]bool{}
	for _, e := range doc.Edges {
		for _, h := range []string{e.SourceHandle, e.TargetHandle} {
			if !strings.HasPrefix(h, "gin:") && !strings.HasPrefix(h, "gout:") {
				continue
			}
			port := strings.TrimPrefix(strings.TrimPrefix(h, "gin:"), "gout:")
			pi, ok := byID[port]
			if !ok {
				t.Errorf("%s: 端口 %s 不存在", e.ID, port)
				continue
			}
			p := doc.Nodes[pi]
			if p.Type != "group-input" && p.Type != "group-output" {
				t.Errorf("%s: %s 不是端口节点（type=%s）", e.ID, port, p.Type)
			}
			owner := e.Target
			if strings.HasPrefix(h, "gout:") {
				owner = e.Source
			}
			if p.Data.PortOf != owner {
				t.Errorf("%s: 端口 %s 归属 %q，边接在 %q 上", e.ID, port, p.Data.PortOf, owner)
			}
			used[port] = true
		}
		if ni, ok := byID[e.Source]; ok && (doc.Nodes[ni].Type == "group-input" || doc.Nodes[ni].Type == "group-output") {
			used[e.Source] = true
		}
		if ni, ok := byID[e.Target]; ok && (doc.Nodes[ni].Type == "group-input" || doc.Nodes[ni].Type == "group-output") {
			used[e.Target] = true
		}
	}
	for _, n := range doc.Nodes {
		if n.Type != "group-input" && n.Type != "group-output" {
			continue
		}
		if !used[n.ID] && !n.Data.BreakPort {
			t.Errorf("端口 %s 没有任何连线（应删掉或接上）", n.ID)
		}
	}
	// 循环的「下一轮」出口必须经 repeatPort 端口表达，不能再有指回容器数据口的
	// 显式回边（那正是被标红的环）。
	repeat := 0
	for _, n := range doc.Nodes {
		if n.Data.RepeatPort {
			repeat++
			used[n.ID] = true
		}
	}
	if repeat != 2 {
		t.Errorf("循环「下一轮」端口数 = %d，want 2（loop-1 新增 + loop-2 透传口）", repeat)
	}
}

// TestBuiltinFlowLoopRetryStillWorks 重查循环的「下一轮」机制回归：出厂画布的
// loop-1 把延迟调小后，not_found 仍连续复查到 streak=3 才判 deleted（主查 1 +
// 重查 2 = 同一会话共查 3 次）——回边改走 repeatPort 后行为不变。
func TestBuiltinFlowLoopRetryStillWorks(t *testing.T) {
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	defer base.SetRuntime(nil)
	sh.EnsureNodeForHost("opencode", "h1", "S", nil)
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "S",
		WriteField: "State", NewValue: "working", Mode: "writeThenRead",
	})
	var mu sync.Mutex
	queries := 0
	base.SetRuntime(&base.Runtime{
		Sheet: sh,
		QuerySession: func(_, _, sid string) (string, string, map[string]string) {
			mu.Lock()
			if sid == "S" {
				queries++
			}
			mu.Unlock()
			return "not_found", "", nil
		},
	})
	flow := withNodeValue(t, BuiltinDefaultFlow(), "center/internal/nodelogic/delay.go#Delay", "delaySeconds", "0.05")
	eng, err := base.NewEngine(flow, nodelogic.NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.RunPollResult(map[string]any{}); err != nil {
		t.Fatalf("RunPollResult: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if n, ok := sh.Find("S"); ok && n.State == "deleted" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	n, ok := sh.Find("S")
	if !ok {
		t.Fatal("会话 S 不见了")
	}
	if n.State != "deleted" {
		t.Fatalf("连续 3 次找不到应判 deleted，got %q（重查循环没跑起来？）", n.State)
	}
	mu.Lock()
	got := queries
	mu.Unlock()
	if got != 3 {
		t.Fatalf("同一会话应查 3 次（主查 + 2 次重查），got %d", got)
	}
}

// TestEngineRejectsCardLevelCycle 引擎与前端同口径的证据：复现重组出的结构性环
// （卡A→卡B→散节点→卡A，执行图解析后 a1→b1→L→a2 无环），引擎必须按画布原图
// 拒绝构建——3839d2b 那批跨卡回接当时就该被拦下。
func TestEngineRejectsCardLevelCycle(t *testing.T) {
	type edge map[string]string
	fn := func(id, name string, parent string) map[string]any {
		d := map[string]any{"node": map[string]any{"name": name}}
		if parent != "" {
			d["parent"] = parent
		}
		return map[string]any{"id": id, "type": "function", "data": d}
	}
	port := func(id, owner, dir string) map[string]any {
		t := "group-input"
		if dir == "out" {
			t = "group-output"
		}
		return map[string]any{"id": id, "type": t, "data": map[string]any{"portOf": owner, "dir": dir}}
	}
	nodes := []any{
		map[string]any{"id": "cardA", "type": "group", "data": map[string]any{"children": []string{"a1", "a2"}}},
		map[string]any{"id": "cardB", "type": "group", "data": map[string]any{"children": []string{"b1"}}},
		fn("a1", "Condition", "cardA"), fn("a2", "Condition", "cardA"), fn("b1", "Condition", "cardB"),
		fn("L", "Condition", ""),
		port("inA1", "cardA", "in"), port("inA2", "cardA", "in"), port("outA", "cardA", "out"),
		port("inB", "cardB", "in"), port("outB", "cardB", "out"),
	}
	edges := []any{
		edge{"id": "e1", "source": "a1", "sourceHandle": "out", "target": "outA", "targetHandle": "i"},
		edge{"id": "e2", "source": "cardA", "sourceHandle": "gout:outA", "target": "cardB", "targetHandle": "gin:inB"},
		edge{"id": "e3", "source": "inB", "sourceHandle": "o", "target": "b1", "targetHandle": "in:data"},
		edge{"id": "e4", "source": "b1", "sourceHandle": "out", "target": "outB", "targetHandle": "i"},
		edge{"id": "e5", "source": "cardB", "sourceHandle": "gout:outB", "target": "L", "targetHandle": "in:data"},
		edge{"id": "e6", "source": "L", "sourceHandle": "out", "target": "cardA", "targetHandle": "gin:inA2"},
		edge{"id": "e7", "source": "inA2", "sourceHandle": "o", "target": "a2", "targetHandle": "in:data"},
		edge{"id": "e8", "source": "inA1", "sourceHandle": "o", "target": "a1", "targetHandle": "in:data"},
	}
	doc, err := json.Marshal(map[string]any{"layoutV": 1, "nodes": nodes, "edges": edges})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if _, err := base.NewEngine(doc, nodelogic.NodeRunner); err == nil {
		t.Fatal("带跨卡回接环的画布应被拒绝构建（引擎口径必须与前端一致）")
	} else if !strings.Contains(err.Error(), "自循环") {
		t.Fatalf("错误信息应说明自循环：%v", err)
	}
}

// TestBuiltinFlowEngineBuilds 出厂画布在引擎上构建成功（两套环判定都过）。
func TestBuiltinFlowEngineBuilds(t *testing.T) {
	if _, err := base.NewEngine(BuiltinDefaultFlow(), nodelogic.NodeRunner); err != nil {
		t.Fatalf("NewEngine(builtin): %v", err)
	}
}
