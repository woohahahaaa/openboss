package nodelogic

import (
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// entry2Sheet：五个会话，S1(system_error) S2(working) S3(working) S4(working) S5(working)。
// 状态由画布写入面盖：Go 创建行不再写默认状态。
func entry2Sheet(t *testing.T) *sheet.Sheet {
	t.Helper()
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	t.Cleanup(func() { base.SetRuntime(nil) })
	for _, id := range []string{"S1", "S2", "S3", "S4", "S5"} {
		sh.EnsureNodeForHost("opencode", "h1", id, nil)
	}
	for _, id := range []string{"S2", "S3", "S4", "S5"} {
		editState(t, sh, id, "working")
	}
	editState(t, sh, "S1", "system_error")
	return sh
}

func editState(t *testing.T, sh *sheet.Sheet, id, state string) {
	t.Helper()
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
		WriteField: "State", NewValue: state, Mode: "writeThenRead",
	})
}

func sheetState(sh *sheet.Sheet, id string) string {
	n, _ := sh.Find(id)
	return n.State
}

// TestEntry2ChainFilteredLoopRetry 入口2 v3 全链路（真实引擎 + 真实 sheet）：
// 枚举 → 按状态筛（常量外接）→ 查询 → 四支路；not_found 走 延迟+循环 支线，
// 连续 3 次找不到判 deleted；循环期间复查只有该会话被查。
func TestEntry2ChainFilteredLoopRetry(t *testing.T) {
	sh := entry2Sheet(t)
	res := map[string]string{ // 轮询结果剧本
		"S1": "ok",        // error + ok → 恢复 working
		"S2": "ok",        // working + ok → 不动
		"S3": "not_found", // 永远 not_found → 循环到 streak=3 → deleted
		"S4": "error",     // working + error → error
		"S5": "archived",  // → archived
	}
	var qmu sync.Mutex
	queried := map[string]int{}
	base.SetRuntime(&base.Runtime{
		Sheet: sh,
		QuerySession: func(host, agent, sid string) (string, string, map[string]string) {
			qmu.Lock()
			queried[sid]++
			qmu.Unlock()
			return res[sid], "detail", nil
		},
	})
	defer base.SetRuntime(nil)

	eng, err := base.NewEngine([]byte(entry2TestFlow()), NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.RunPollResult(map[string]any{}); err != nil {
		t.Fatalf("RunPollResult: %v", err)
	}

	// 同步支路立即可断言。
	if s := sheetState(sh, "S1"); s != "working" {
		t.Fatalf("S1 ok+故障态 → %q, want working", s)
	}
	if s := sheetState(sh, "S2"); s != "working" {
		t.Fatalf("S2 ok+working → %q, want working", s)
	}
	if s := sheetState(sh, "S4"); s != "system_error" {
		t.Fatalf("S4 error+working → %q, want error", s)
	}
	if s := sheetState(sh, "S5"); s != "archived" {
		t.Fatalf("S5 archived → %q, want archived", s)
	}

	// 循环支线：S3 延迟 0.05s × 2 圈后 streak=3 → deleted。
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if sheetState(sh, "S3") == "deleted" {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if s := sheetState(sh, "S3"); s != "deleted" {
		t.Fatalf("S3 循环复查后 → %q, want deleted", s)
	}
	// S3 共被查 3 次（主扫 1 + 循环 2）；其他会话各 1 次且不被循环复查。
	qmu.Lock()
	c3, c1, c2 := queried["S3"], queried["S1"], queried["S2"]
	qmu.Unlock()
	if c3 != 3 {
		t.Fatalf("S3 查询 %d 次, want 3", c3)
	}
	if c1 != 1 || c2 != 1 {
		t.Fatalf("S1/S2 不应被循环复查: %d/%d", c1, c2)
	}
	// 判删后循环停止（不再有新查询）。
	time.Sleep(200 * time.Millisecond)
	qmu.Lock()
	after := queried["S3"]
	qmu.Unlock()
	if after != c3 {
		t.Fatalf("deleted 后仍有查询: %d → %d", c3, after)
	}
}

// TestEntry2ChainPollsTerminal 终态（deleted/archived）也在查询清单里，但
// poll ok 只解除查询故障态 system_error——终态/投递故障态不被洗回 working。
func TestEntry2ChainPollsTerminal(t *testing.T) {
	sh := entry2Sheet(t)
	editState(t, sh, "S2", "deleted")
	editState(t, sh, "S5", "archived")
	base.SetRuntime(&base.Runtime{
		Sheet:        sh,
		QuerySession: func(host, agent, sid string) (string, string, map[string]string) { return "ok", "", nil },
	})
	defer base.SetRuntime(nil)
	eng, err := base.NewEngine([]byte(entry2TestFlow()), NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.RunPollResult(map[string]any{}); err != nil {
		t.Fatalf("RunPollResult: %v", err)
	}
	for _, id := range []string{"S2", "S5"} {
		want := map[string]string{"S2": "deleted", "S5": "archived"}[id]
		if s := sheetState(sh, id); s != want {
			t.Fatalf("%s poll ok 不应洗回 working，want %s: %q", id, want, s)
		}
	}
}

// entry2TestFlow 入口2 v3 链路（与部署画布同构，延迟秒/循环间隔用小值便于测试）。
func entry2TestFlow() string {
	nodes := []map[string]any{
		fnNode("timer", "Timer", 0, 0, map[string]string{"periodSeconds": "30"}),
		fnNode("const", "Constant", 1, 1, map[string]string{"value": "working;subsession_working;stopped;system_error;sick;remind_failed;deleted;archived"}),
		fnNode("qsheet", "Session Sheet", 2, 0, map[string]string{"op": "read", "outputMode": "all", "filterField": "State", "filterValues": ""}),
		fnNode("query", "Query Eye", 3, 0, map[string]string{"sessionFields": "sessionID;agent;host"}),
		{
			"id":       "box",
			"type":     "foreach",
			"position": map[string]any{"x": 4 * 360, "y": 0},
			"data": map[string]any{
				"title":    "foreach 逐条分流",
				"children": []string{"cls", "okread", "okfault", "okrevive", "okclear", "toread", "toworking", "toerr", "nfread", "nffirst", "nfw1", "nfw2", "rback", "loop", "nfdel", "delay", "query2", "arch"},
			},
		},
		fnNode("cls", "Condition", 5, 0, map[string]string{"rules": e2ClsRules()}),
		fnNode("okread", "Session Sheet", 6, 1, sheetCfg("read", "item.sessionID", "", "")),
		fnNode("okfault", "Condition", 7, 1, map[string]string{"rules": e2FaultRules()}),
		fnNode("okrevive", "Session Sheet", 8, 0, sheetCfg("write", "sessionID", "State;NotFoundStreak;NotFoundStreakAt", "working;0;0")),
		fnNode("okclear", "Session Sheet", 8, 2, sheetCfg("write", "sessionID", "NotFoundStreak;NotFoundStreakAt", "0;0")),
		fnNode("toread", "Session Sheet", 6, 3, sheetCfg("read", "item.sessionID", "", "")),
		fnNode("toworking", "Condition", 7, 3, map[string]string{"rules": e2WorkingRules()}),
		fnNode("toerr", "Session Sheet", 8, 3, sheetCfg("write", "sessionID", "State", "system_error")),
		fnNode("nfread", "Session Sheet", 6, 5, sheetCfg("read", "item.sessionID", "", "")),
		fnNode("nffirst", "Condition", 7, 5, map[string]string{"rules": e2FirstRules()}),
		fnNode("nfw1", "Session Sheet", 8, 4, sheetCfg("write", "sessionID", "NotFoundStreak;NotFoundStreakAt", "+1;now")),
		fnNode("nfw2", "Session Sheet", 8, 6, sheetCfg("write", "sessionID", "NotFoundStreak", "+1")),
		fnNode("loop", "Loop", 9, 5, map[string]string{
			"maxLoops":       "10",
			"breakCondition": `{"field":"NotFoundStreak","op":">=","value":"3"}`,
		}),
		fnNode("rback", "Session Sheet", 8, 5, sheetCfg("read", "sessionID", "", "")),
		fnNode("nfdel", "Session Sheet", 10, 5, sheetCfg("write", "sessionID", "State", "deleted")),
		fnNode("delay", "Delay", 9, 7, map[string]string{"delaySeconds": "0.05"}),
		fnNode("query2", "Query Eye", 10, 7, map[string]string{"arrayField": "sessionID", "sessionFields": "sessionID;agent;host"}),
		fnNode("arch", "Session Sheet", 6, 8, sheetCfg("write", "item.sessionID", "State", "archived")),
	}
	type edge struct {
		ID           string `json:"id"`
		Source       string `json:"source"`
		Target       string `json:"target"`
		SourceHandle string `json:"sourceHandle"`
		TargetHandle string `json:"targetHandle"`
	}
	edges := []edge{
		{"e1", "timer", "qsheet", "out", "in:data"},
		{"e3", "const", "qsheet", "out", "in:filterValues"},
		{"e4", "qsheet", "query", "out", "in:data"},
		{"e5", "query", "box", "out", "in:data"},
		{"e7", "cls", "okread", "out:queryOk", "in:data"},
		{"e8", "cls", "toread", "out:queryError", "in:data"},
		{"e9", "cls", "nfread", "out:notFound", "in:data"},
		{"e10", "cls", "arch", "out:archived", "in:data"},
		{"e11", "okread", "okfault", "out", "in:data"},
		{"e12", "okfault", "okrevive", "out:faultState", "in:data"},
		{"e13", "okfault", "okclear", "out:other", "in:data"},
		{"e14", "toread", "toworking", "out", "in:data"},
		{"e15", "toworking", "toerr", "out:isWorking", "in:data"},
		{"e16", "nfread", "nffirst", "out", "in:data"},
		{"e17", "nffirst", "nfw1", "out:firstTime", "in:data"},
		{"e18", "nffirst", "nfw2", "out:other", "in:data"},
		{"e19", "nfw1", "rback", "out", "in:data"},
		{"e20", "nfw2", "rback", "out", "in:data"},
		{"e20b", "rback", "loop", "out", "in:data"},
		{"e21", "loop", "nfdel", "out:break", "in:data"},
		{"e22", "loop", "delay", "out:continue", "in:data"},
		{"e23", "delay", "query2", "out", "in:data"},
		{"e24", "query2", "box", "out", "in:data"}, // 回环：复查结果重新进容器逐条分流
	}
	doc, err := json.Marshal(map[string]any{"layoutV": 37, "nodes": nodes, "edges": edges})
	if err != nil {
		return ""
	}
	return string(doc)
}

func e2ClsRules() string {
	return `[{"name":"queryOk","match":"all","conds":[{"field":"item.result","op":"=","value":"ok"}]},{"name":"queryError","match":"all","conds":[{"field":"item.result","op":"=","value":"error"}]},{"name":"notFound","match":"all","conds":[{"field":"item.result","op":"=","value":"not_found"}]},{"name":"archived","match":"all","conds":[{"field":"item.result","op":"=","value":"archived"}]}]`
}

func e2FaultRules() string {
	// 复活名单只留查询故障态：poll ok 只证明「查得到」，sick 等恢复靠各自链路。
	return `[{"name":"faultState","match":"any","conds":[{"field":"State","op":"=","value":"system_error"}]}]`
}

func e2WorkingRules() string {
	return `[{"name":"isWorking","match":"all","conds":[{"field":"State","op":"=","value":"working"}]}]`
}

func e2FirstRules() string {
	return `[{"name":"firstTime","match":"all","conds":[{"field":"NotFoundStreakAt","op":"=","value":"0"}]}]`
}

func sheetCfg(op, match, fields, vals string) map[string]string {
	return map[string]string{"op": op, "matchFields": match, "writeFields": fields, "newValues": vals}
}
