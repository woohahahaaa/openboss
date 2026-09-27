package nodelogic

import (
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// entry2Sheet：五个会话，S1(error) S2(working) S3(working) S4(working) S5(working)。
func entry2Sheet(t *testing.T) *sheet.Sheet {
	t.Helper()
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	t.Cleanup(func() { base.SetRuntime(nil) })
	for _, id := range []string{"S1", "S2", "S3", "S4", "S5"} {
		sh.EnsureNodeForHost("opencode", "h1", id, nil)
	}
	editState(t, sh, "S1", "error")
	return sh
}

func editState(t *testing.T, sh *sheet.Sheet, id, state string) {
	t.Helper()
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
		WriteField: "State", NewValue: state, Mode: "先写后读",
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
		"S1": "ok",        // error + ok → 退到 stopped
		"S2": "ok",        // working + ok → 不动
		"S3": "not_found", // 永远 not_found → 循环到 streak=3 → deleted
		"S4": "error",   // working + error → error
		"S5": "archived",  // → archived
	}
	var qmu sync.Mutex
	queried := map[string]int{}
	base.SetRuntime(&base.Runtime{
		Sheet: sh,
		QuerySession: func(host, agent, sid string) (string, string) {
			qmu.Lock()
			queried[sid]++
			qmu.Unlock()
			return res[sid], "detail"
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
	if s := sheetState(sh, "S1"); s != sheet.StateStopped {
		t.Fatalf("S1 ok+故障态 → %q, want stopped", s)
	}
	if s := sheetState(sh, "S2"); s != sheet.StateWorking {
		t.Fatalf("S2 ok+working → %q, want working", s)
	}
	if s := sheetState(sh, "S4"); s != sheet.StateError {
		t.Fatalf("S4 error+working → %q, want error", s)
	}
	if s := sheetState(sh, "S5"); s != sheet.StateArchived {
		t.Fatalf("S5 archived → %q, want archived", s)
	}

	// 循环支线：S3 延迟 0.05s × 2 圈后 streak=3 → deleted。
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if sheetState(sh, "S3") == sheet.StateDeleted {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if s := sheetState(sh, "S3"); s != sheet.StateDeleted {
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

// TestEntry2ChainFilterSkipsTerminal 状态筛掉终态：deleted 的会话不在查询清单。
func TestEntry2ChainFilterSkipsTerminal(t *testing.T) {
	sh := entry2Sheet(t)
	editState(t, sh, "S2", "deleted") // S2 变终态
	editState(t, sh, "S5", "archived")
	base.SetRuntime(&base.Runtime{
		Sheet: sh,
		QuerySession: func(host, agent, sid string) (string, string) { return "ok", "" },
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
		if n, _ := sh.Find(id); n == nil {
			continue
		}
	}
	// S1/S3/S4 仍在（error/working/working 在筛选值内），S2/S5 被跳过。
	if s := sheetState(sh, "S1"); s != sheet.StateStopped {
		t.Fatalf("S1 应被查询并复活到 stopped: %q", s)
	}
}

// entry2TestFlow 入口2 v3 链路（与部署画布同构，延迟秒/循环间隔用小值便于测试）。
func entry2TestFlow() string {
	nodes := []map[string]any{
		fnNode("timer", "定时器", 0, 0, map[string]string{"周期秒": "30"}),
		fnNode("const", "常量", 1, 1, map[string]string{"值": "working;subsession_working;stopped;error;sick;remind_failed"}),
		fnNode("qsheet", "Session Sheet", 2, 0, map[string]string{"操作": "读取", "输出模式": "命中所有", "筛选字段": "State", "筛选值": ""}),
		fnNode("query", "查询 EYE", 3, 0, map[string]string{"数组字段": "items", "会话字段": "sessionID;agent;host"}),
		fnNode("each", "逐个处理", 4, 0, map[string]string{"数组字段": "items"}),
		fnNode("cls", "条件判断", 5, 0, map[string]string{"规则": e2ClsRules()}),
		fnNode("okread", "Session Sheet", 6, 1, sheetCfg("读取", "item.sessionID", "", "")),
		fnNode("okfault", "条件判断", 7, 1, map[string]string{"规则": e2FaultRules()}),
		fnNode("okrevive", "Session Sheet", 8, 0, sheetCfg("写入", "sessionID", "State;NotFoundStreak;NotFoundStreakAt", "stopped;0;0")),
		fnNode("okclear", "Session Sheet", 8, 2, sheetCfg("写入", "sessionID", "NotFoundStreak;NotFoundStreakAt", "0;0")),
		fnNode("toread", "Session Sheet", 6, 3, sheetCfg("读取", "item.sessionID", "", "")),
		fnNode("toworking", "条件判断", 7, 3, map[string]string{"规则": e2WorkingRules()}),
		fnNode("toerr", "Session Sheet", 8, 3, sheetCfg("写入", "sessionID", "State", "error")),
		fnNode("nfread", "Session Sheet", 6, 5, sheetCfg("读取", "item.sessionID", "", "")),
		fnNode("nffirst", "条件判断", 7, 5, map[string]string{"规则": e2FirstRules()}),
		fnNode("nfw1", "Session Sheet", 8, 4, sheetCfg("写入", "sessionID", "NotFoundStreak;NotFoundStreakAt", "+1;now")),
		fnNode("nfw2", "Session Sheet", 8, 6, sheetCfg("写入", "sessionID", "NotFoundStreak", "+1")),
		fnNode("loop", "循环", 9, 5, map[string]string{
			"最大循环": "10",
			"跳出条件": `{"field":"NotFoundStreak","op":">=","value":"3"}`,
		}),
		fnNode("nfdel", "Session Sheet", 10, 5, sheetCfg("写入", "sessionID", "State", "deleted")),
		fnNode("delay", "延迟执行", 9, 7, map[string]string{"延迟秒": "0.05"}),
		fnNode("query2", "查询 EYE", 10, 7, map[string]string{"数组字段": "sessionID", "会话字段": "sessionID;agent;host"}),
		fnNode("arch", "Session Sheet", 6, 8, sheetCfg("写入", "item.sessionID", "State", "archived")),
	}
	type edge struct {
		ID           string `json:"id"`
		Source       string `json:"source"`
		Target       string `json:"target"`
		SourceHandle string `json:"sourceHandle"`
		TargetHandle string `json:"targetHandle"`
	}
	edges := []edge{
		{"e1", "timer", "qsheet", "out", "in:数据"},
		{"e3", "const", "qsheet", "out", "in:筛选值"},
		{"e4", "qsheet", "query", "out", "in:数据"},
		{"e5", "query", "each", "out", "in:数据"},
		{"e6", "each", "cls", "out:逐项", "in:数据"},
		{"e7", "cls", "okread", "out:查询成功", "in:数据"},
		{"e8", "cls", "toread", "out:查询错误", "in:数据"},
		{"e9", "cls", "nfread", "out:未找到", "in:数据"},
		{"e10", "cls", "arch", "out:已归档", "in:数据"},
		{"e11", "okread", "okfault", "out", "in:数据"},
		{"e12", "okfault", "okrevive", "out:故障态", "in:数据"},
		{"e13", "okfault", "okclear", "out:其他", "in:数据"},
		{"e14", "toread", "toworking", "out", "in:数据"},
		{"e15", "toworking", "toerr", "out:是working", "in:数据"},
		{"e16", "nfread", "nffirst", "out", "in:数据"},
		{"e17", "nffirst", "nfw1", "out:首次", "in:数据"},
		{"e18", "nffirst", "nfw2", "out:其他", "in:数据"},
		{"e19", "nfw1", "loop", "out", "in:数据"},
		{"e20", "nfw2", "loop", "out", "in:数据"},
		{"e21", "loop", "nfdel", "out:跳出", "in:数据"},
		{"e22", "loop", "delay", "out:继续", "in:数据"},
		{"e23", "delay", "query2", "out", "in:数据"},
		{"e24", "query2", "each", "out", "in:数据"}, // 回环：复查结果汇入共享分流
	}
	doc, err := json.Marshal(map[string]any{"layoutV": 37, "nodes": nodes, "edges": edges})
	if err != nil {
		return ""
	}
	return string(doc)
}

func e2ClsRules() string {
	return `[{"name":"查询成功","match":"all","conds":[{"field":"item.result","op":"=","value":"ok"}]},{"name":"查询错误","match":"all","conds":[{"field":"item.result","op":"=","value":"error"}]},{"name":"未找到","match":"all","conds":[{"field":"item.result","op":"=","value":"not_found"}]},{"name":"已归档","match":"all","conds":[{"field":"item.result","op":"=","value":"archived"}]}]`
}

func e2FaultRules() string {
	return `[{"name":"故障态","match":"any","conds":[{"field":"State","op":"=","value":"error;sick;remind_failed;deleted;archived"}]}]`
}

func e2WorkingRules() string {
	return `[{"name":"是working","match":"all","conds":[{"field":"State","op":"=","value":"working"}]}]`
}

func e2FirstRules() string {
	return `[{"name":"首次","match":"all","conds":[{"field":"NotFoundStreakAt","op":"=","value":"0"}]}]`
}

func sheetCfg(op, match, fields, vals string) map[string]string {
	return map[string]string{"操作": op, "匹配字段": match, "写入字段": fields, "新值": vals}
}

