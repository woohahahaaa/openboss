package nodelogic

import (
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// TestEntry3ChainReminders 入口3 全链路（真实引擎 + 真实 sheet）：
// 监工提醒（安静达标→发送→记账→达上限 sick）、进度提醒（到间隔→发送→推锚点、
// 100%→停）、终态宽限驱逐。
func TestEntry3ChainReminders(t *testing.T) {
	sh := sheet.New(5, nil)
	var mu sync.Mutex
	sent := map[string]int{}
	base.SetRuntime(&base.Runtime{
		Sheet: sh,
		SendReminder: func(sid, text string) bool {
			mu.Lock()
			sent[sid]++
			mu.Unlock()
			return true
		},
		RemindText:    func(source, sid string) string { return source + "@" + sid },
		RemoveSession: func(sid string) { sh.Remove(sid) },
	})
	defer base.SetRuntime(nil)

	now := time.Now().Unix()
	// 进度提醒间隔按配置口径进派生字段（生产默认 20 分钟；这里 600 秒让 F 的
	// 700 秒陈旧报告正好到期）。
	base.SetProgressRemindSec(600)
	defer base.SetProgressRemindSec(0)
	for _, id := range []string{"A", "B", "C", "D", "E", "F", "G", "H", "I", "J"} {
		sh.EnsureNodeForHost("opencode", "h1", id, nil)
	}
	// I is a parent with a live child; J is a stale subsession_working parent.
	sh.EnsureNodeForHost("opencode", "h1", "I-child", []string{"I"})
	// The canvas writes the child's state; the live-child check reads the
	// configured state list against the stored state.
	if c, ok := sh.Find("I-child"); ok {
		c.State = "working"
	}
	edit := func(id, f, v string) {
		base.EditSheet(base.SheetOption{Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id, WriteField: f, NewValue: v, Mode: "writeThenRead"})
	}
	mk := func(id, f, v string) { edit(id, f, v) }
	state := func(id string) string { n, _ := sh.Find(id); return n.State }
	exists := func(id string) bool { _, ok := sh.Find(id); return ok }
	reminded := func(id string) int { n, _ := sh.Find(id); return n.ReminderedCount }
	remindedAt := func(id string) int64 { n, _ := sh.Find(id); return n.ProgressRemindedAt }
	sentTo := func(id string) int { mu.Lock(); defer mu.Unlock(); return sent[id] }

	mk("A", "State;QuietSeconds;LastValidAt;ReminderedCount;LastRemindedAt", fmt.Sprintf("working;5;%d;0;0", now-100))
	mk("B", "State;QuietSeconds;LastValidAt;ReminderedCount;LastRemindedAt", fmt.Sprintf("working;5;%d;9;0", now-100))
	mk("C", "State;QuietSeconds;LastValidAt;ReminderedCount;LastRemindedAt", fmt.Sprintf("working;5;%d;0;0", now-1))
	mk("D", "State;EndAt", fmt.Sprintf("stopped;%d", now-400))
	mk("E", "State;LastValidAt", fmt.Sprintf("error;%d", now-400))
	mk("F", "State;ProgressRemindedAt", fmt.Sprintf("working;%d", now-700))
	mk("G", "State;ProgressPercent;ProgressRemindedAt", fmt.Sprintf("working;100;%d", now-700))
	mk("H", "State;QuietSeconds;LastValidAt;ReminderedCount;LastRemindedAt;Freezing", fmt.Sprintf("working;5;%d;0;0;5", now-100))
	mk("J", "State", "subsession_working")

	eng, err := base.NewEngine([]byte(entry3TestFlow()), NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	// 全量扫表：一次 Timer 触发读全表 → Foreach 逐条下发，所有会话在同一轮
	// 里各自判定，不需要（也不应该）逐个 session 调用。
	if err := eng.RunPoll(map[string]any{}); err != nil {
		t.Fatalf("RunPoll: %v", err)
	}

	if sentTo("A") != 1 || reminded("A") != 1 {
		t.Fatalf("A 安静达标应发 1 次并记 1：发送=%d 计数=%d", sentTo("A"), reminded("A"))
	}
	if state("B") != "sick" {
		t.Fatalf("B 第 10 次应置 sick，got %q（发送=%d 计数=%d）", state("B"), sentTo("B"), reminded("B"))
	}
	if sentTo("C") != 0 {
		t.Fatalf("C 未到静默阈值不该发")
	}
	if exists("D") || exists("E") {
		t.Fatalf("D/E 终态超宽限应删除：D=%v E=%v", exists("D"), exists("E"))
	}
	if sentTo("F") != 1 || remindedAt("F") < now-10 {
		t.Fatalf("F 进度到间隔应发并刷新 C：发送=%d C=%d", sentTo("F"), remindedAt("F"))
	}
	if state("G") != "stopped" {
		t.Fatalf("G 进度 100%% 应停，got %q", state("G"))
	}
	if n, _ := sh.Find("G"); n.ProgressReportedAt != 0 || n.ProgressPercent != nil || n.RemainingSeconds != nil || n.ProgressRemindedAt != 0 {
		t.Fatalf("G 停止后进度字段应清空：%+v", n)
	}
	if sentTo("H") != 0 {
		t.Fatalf("H 冻结不该发")
	}
	if state("I") != "subsession_working" {
		t.Fatalf("I 有活跃子会话应置 subsession_working，got %q", state("I"))
	}
	if state("J") != "working" {
		t.Fatalf("J 无活跃子会话应退回 working，got %q", state("J"))
	}
}

// TestEntry3ProgressFullWithLiveChild 100% 停止让位于活跃子会话：前置检查先
// 提升 subsession_working（进度字段保留、不落 stopped）；子会话结束后退回
// working，再下一轮才真正走 100% 停止并清空进度字段。
func TestEntry3ProgressFullWithLiveChild(t *testing.T) {
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{
		Sheet:        sh,
		SendReminder: func(sid, text string) bool { return true },
		RemindText:   func(source, sid string) string { return source + "@" + sid },
	})
	defer base.SetRuntime(nil)
	sh.EnsureNodeForHost("opencode", "h1", "P", nil)
	sh.EnsureNodeForHost("opencode", "h1", "PC", []string{"P"})
	if pc, ok := sh.Find("PC"); ok {
		pc.State = "working" // 画布写入的状态
	}
	now := time.Now().Unix()
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "P",
		WriteField: "State;ProgressPercent;ProgressReportedAt;ProgressRemindedAt",
		NewValue:   fmt.Sprintf("working;100;%d;%d", now-100, now-700), Mode: "writeThenRead",
	})
	eng, err := base.NewEngine([]byte(entry3TestFlow()), NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}

	// 第 1 轮：有活跃子 → 前置检查提升 subsession_working，100% 停止顺延。
	if err := eng.RunPoll(map[string]any{}); err != nil {
		t.Fatalf("RunPoll1: %v", err)
	}
	pn, _ := sh.Find("P")
	if pn.State != "subsession_working" {
		t.Fatalf("有活跃子应先提升 subsession_working，got %q", pn.State)
	}
	if pn.ProgressPercent == nil || *pn.ProgressPercent != 100 {
		t.Fatalf("提升不应清进度：%+v", pn)
	}

	// 子会话停止：先退回 working，下一轮才 stopped + 清空。
	base.EditSheet(base.SheetOption{
		Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "PC",
		WriteField: "State", NewValue: "stopped", Mode: "writeThenRead",
	})
	if err := eng.RunPoll(map[string]any{}); err != nil {
		t.Fatalf("RunPoll2: %v", err)
	}
	pn, _ = sh.Find("P")
	if pn.State != "working" {
		t.Fatalf("子会话结束后应退回 working，got %q", pn.State)
	}
	if err := eng.RunPoll(map[string]any{}); err != nil {
		t.Fatalf("RunPoll3: %v", err)
	}
	pn, _ = sh.Find("P")
	if pn.State != "stopped" {
		t.Fatalf("第 3 轮应 stopped，got %q", pn.State)
	}
	if pn.ProgressReportedAt != 0 || pn.ProgressPercent != nil || pn.RemainingSeconds != nil || pn.ProgressRemindedAt != 0 {
		t.Fatalf("停止后应清空进度字段：%+v", pn)
	}
}

// TestEntry3ChainSendFailRetry 发送失败走重试链：最多发 3 次（首次+2 补发），
// 成功后只记 1 次；全失败则放弃、不记数。
func TestEntry3ChainSendFailRetry(t *testing.T) {
	sh := sheet.New(2, nil)
	var mu sync.Mutex
	calls := map[string]int{}
	base.SetRuntime(&base.Runtime{
		Sheet: sh,
		SendReminder: func(sid, text string) bool {
			mu.Lock()
			calls[sid]++
			mu.Unlock()
			return false
		},
		RemindText: func(source, sid string) string { return source + "@" + sid },
	})
	defer base.SetRuntime(nil)

	for _, id := range []string{"A", "B"} {
		sh.EnsureNodeForHost("opencode", "h1", id, nil)
	}
	now := time.Now().Unix()
	mk := func(id, f, v string) {
		base.EditSheet(base.SheetOption{Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id, WriteField: f, NewValue: v, Mode: "writeThenRead"})
	}
	mk("A", "State;QuietSeconds;LastValidAt;ReminderedCount;LastRemindedAt", fmt.Sprintf("working;5;%d;0;0", now-100))

	eng, err := base.NewEngine([]byte(entry3TestFlow()), NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	// 全失败：最多 3 次尝试（首次 + 2 补发）后放弃，计数保持 0。
	if err := eng.RunPoll(map[string]any{}); err != nil {
		t.Fatalf("RunPoll: %v", err)
	}
	// Delay(0.05s) 由引擎异步投递，等重试链跑完再断言。
	time.Sleep(300 * time.Millisecond)
	mu.Lock()
	a := calls["A"]
	mu.Unlock()
	if a != 3 {
		t.Fatalf("全失败应尝试 3 次，got %d", a)
	}
	if n, _ := sh.Find("A"); n.ReminderedCount != 0 {
		t.Fatalf("全失败不应记数：ReminderedCount=%d", n.ReminderedCount)
	}
}

func entry3TestFlow() string {
	readAll := map[string]string{
		"op": "read", "outputMode": "all", "filterField": "State", "filterValues": "",
		"matchFields": "sessionID;agent;host", "writeFields": "", "newValues": "",
	}
	// 容器的逐条成员（与默认拓扑同构）：读全表后数组进容器，这些成员按元素各跑一遍。
	boxChildren := []string{
		"scpre", "csubany", "wsubany", "cissub", "wdemote",
		"exq", "cevict", "cq", "cfill", "wfill", "sndq", "cokq", "wq", "retryloop",
		"cmax", "rq", "wsick", "cp", "clrstop", "wstopstop",
		"sndp", "cokp", "wp", "del",
	}
	nodes := []map[string]any{
		fnNode("t3", "Timer", 0, 0, map[string]string{"periodSeconds": "1"}),
		fnNode("rd", "Session Sheet", 1, 0, readAll),
		{
			"id":       "box",
			"type":     "foreach",
			"position": map[string]any{"x": 720, "y": 0},
			"data":     map[string]any{"title": "Foreach 逐条", "children": boxChildren},
		},
		// 前置子会话检查：有活跃子 → subsession_working；已是 sub 且无活跃子 → 退回 working
		// （并重新起算静默计时，LastValidAt=now：等子会话的整段时间不算父会话的静默）；
		// 其余情况交给后面的既有逻辑。
		fnNode("scpre", "Subsession Check", 3, 0, map[string]string{"states": "working;subsession_working", "field": "State"}),
		fnNode("csubany", "Condition", 4, 0, map[string]string{"rules": e3SubAnyRules()}),
		fnNode("wsubany", "Session Sheet", 5, 0, sheetCfg("write", "sessionID", "State;StateColor", "subsession_working;#4cc157")),
		fnNode("cissub", "Condition", 6, 0, map[string]string{"rules": e3IsSubRules()}),
		fnNode("wdemote", "Session Sheet", 7, 0, sheetCfg("write", "sessionID", "State;LastValidAt;StateColor", "working;now;#4cc157")),
		fnNode("exq", "Extract", 3, 1, map[string]string{"field": "QuietSeconds", "defaultValue": ""}),
		fnNode("cevict", "Condition", 4, 1, map[string]string{"rules": e3EvictRules()}),
		fnNode("del", "Session Sheet", 5, 1, map[string]string{"op": "delete", "matchFields": "sessionID", "writeFields": "", "newValues": ""}),
		fnNode("cq", "Condition", 4, 2, map[string]string{"rules": e3QuietRules()}),
		fnNode("cfill", "Condition", 4, 4, map[string]string{"rules": e3FillRules()}),
		fnNode("wfill", "Session Sheet", 5, 4, sheetCfg("write", "sessionID", "QuietSeconds", "300")),
		fnNode("sndq", "Send Reminder", 5, 2, map[string]string{"remindSource": "supervisor"}),
		fnNode("cokq", "Condition", 6, 2, map[string]string{"rules": e3OkRules()}),
		fnNode("wq", "Session Sheet", 7, 2, sheetCfg("write", "sessionID", "ReminderedCount;LastRemindedAt", "+1;now")),
		// 补发重试：循环容器（与默认拓扑同构）——数据进容器跑一轮循环体，
		// 体内连回容器 = 下一轮；最多补发 2 次。
		{
			"id":       "retryloop",
			"type":     "foreach",
			"position": map[string]any{"x": 2160, "y": 720},
			"data": map[string]any{
				"title": "Loop", "loopKind": true,
				"children": []string{"rdelay2", "sndq2", "cokq2"},
				"values":   map[string]string{"maxLoops": "2", "breakCondition": ""},
			},
		},
		{
			"id":       "retryloop-in",
			"type":     "group-input",
			"position": map[string]any{"x": 0, "y": 0},
			"data":     map[string]any{"portOf": "retryloop", "dir": "in", "label": "数据", "dataPort": true},
		},
		fnNode("rdelay2", "Delay", 7, 3, map[string]string{"delaySeconds": "0.05"}),
		fnNode("sndq2", "Send Reminder", 8, 3, map[string]string{"remindSource": "supervisor"}),
		fnNode("cokq2", "Condition", 9, 3, map[string]string{"rules": e3OkRules()}),
		fnNode("cmax", "Condition", 8, 2, map[string]string{"rules": e3MaxRules()}),
		fnNode("rq", "Session Sheet", 8, 3, sheetCfg("read", "sessionID", "", "")),
		fnNode("wsick", "Session Sheet", 9, 2, sheetCfg("write", "sessionID", "State;EndAt", "sick;now")),
		fnNode("cp", "Condition", 4, 3, map[string]string{"rules": e3ProgRules()}),
		// 100%（轮询兜底）与 boss stop 同一条停止链：清进度 → stopped；
		// 有活跃子会话时前置检查已先提升 subsession_working，停止顺延到子会话结束。
		fnNode("clrstop", "Clear Progress", 5, 3, map[string]string{}),
		fnNode("wstopstop", "Session Sheet", 8, 4, sheetCfg("write", "sessionID", "State;EndAt;StateColor", "stopped;now;#f07900")),
		fnNode("sndp", "Send Reminder", 5, 5, map[string]string{"remindSource": "progress"}),
		fnNode("cokp", "Condition", 6, 5, map[string]string{"rules": e3OkRules()}),
		fnNode("wp", "Session Sheet", 7, 5, sheetCfg("write", "sessionID", "ProgressRemindedAt", "now")),
	}
	type edge struct {
		ID           string `json:"id"`
		Source       string `json:"source"`
		Target       string `json:"target"`
		SourceHandle string `json:"sourceHandle"`
		TargetHandle string `json:"targetHandle"`
	}
	edges := []edge{
		{"y1", "t3", "rd", "out", "in:data"},
		{"y2", "rd", "box", "out", "in:data"},
		{"z1", "scpre", "csubany", "out", "in:data"},
		{"z2", "csubany", "wsubany", "out:hasChild", "in:data"},
		{"z3", "csubany", "cissub", "out:other", "in:data"},
		{"z4", "cissub", "wdemote", "out:isSub", "in:data"},
		{"z5", "cissub", "exq", "out:other", "in:data"},
		{"z6", "cissub", "cevict", "out:other", "in:data"},
		{"z7", "cissub", "cq", "out:other", "in:data"},
		{"z8", "cissub", "cfill", "out:other", "in:data"},
		{"z9", "cissub", "cp", "out:other", "in:data"},
		{"y3", "exq", "cq", "out", "in:value:0:3"},
		{"y4", "exq", "cq", "out", "in:value:0:5"},
		{"y6", "cevict", "del", "out:terminalGraceExceeded", "in:data"},
		{"y7", "cevict", "del", "out:stoppedGraceExceeded", "in:data"},
		{"y9", "cq", "sndq", "out:quietReached", "in:data"},
		{"y9b", "cfill", "wfill", "out:quietUnset", "in:data"},
		{"y10", "sndq", "cokq", "out", "in:data"},
		{"y11", "cokq", "wq", "out:success", "in:data"},
		{"y11b", "cokq", "retryloop", "out:other", "gin:retryloop-in"},
		{"r1", "rdelay2", "sndq2", "out", "in:data"},
		{"r2", "sndq2", "cokq2", "out", "in:data"},
		{"r3", "cokq2", "retryloop", "out:other", "gin:retryloop-in"},
		{"r4", "cokq2", "wq", "out:success", "in:data"},
		{"y12", "wq", "rq", "out", "in:data"},
		{"y12b", "rq", "cmax", "out", "in:data"},
		{"y13", "cmax", "wsick", "out:maxReached", "in:data"},
		{"y15", "cp", "clrstop", "out:progressFull", "in:data"},
		{"y15b", "clrstop", "wstopstop", "out", "in:data"},
		{"y16", "cp", "sndp", "out:estimateDue", "in:data"},
		{"y16b", "cp", "sndp", "out:intervalDue", "in:data"},
		{"y16c", "cp", "wp", "out:remindUnset", "in:data"},
		{"y17", "sndp", "cokp", "out", "in:data"},
		{"y18", "cokp", "wp", "out:success", "in:data"},
	}
	return flowJSON(nodes, edges)
}

func e3FillRules() string {
	return `[{"name":"quietUnset","match":"all","conds":[{"field":"QuietSeconds","op":"=","value":"0"}]}]`
}

func e3EvictRules() string {
	return `[{"name":"terminalGraceExceeded","match":"all","conds":[{"field":"State","op":"=","value":"error;deleted;archived"},{"field":"LastActivityAgo","op":">=","value":"300"}]},{"name":"stoppedGraceExceeded","match":"all","conds":[{"field":"State","op":"=","value":"stopped"},{"field":"sinceEndSec","op":">=","value":"300"}]}]`
}

func e3QuietRules() string {
	return `[{"name":"quietReached","match":"all","conds":[{"field":"State","op":"=","value":"working"},{"field":"Freezing","op":"=","value":"0"},{"field":"QuietSeconds","op":">","value":"0"},{"field":"LastActivityAgo","op":">=","value":""},{"field":"ReminderedCount","op":"<","value":"10"},{"field":"sinceLastRemindSec","op":">=","value":""}]}]`
}

func e3OkRules() string {
	return `[{"name":"success","match":"all","conds":[{"field":"success","op":"=","value":"true"}]}]`
}

func e3MaxRules() string {
	return `[{"name":"maxReached","match":"all","conds":[{"field":"ReminderedCount","op":">=","value":"10"}]}]`
}

func e3SubAnyRules() string {
	return `[{"name":"hasChild","match":"all","conds":[{"field":"count","op":">","value":"0"}]}]`
}

func e3IsSubRules() string {
	return `[{"name":"isSub","match":"all","conds":[{"field":"State","op":"=","value":"subsession_working"}]}]`
}

func e3ProgRules() string {
	return `[{"name":"progressFull","match":"all","conds":[{"field":"isRoot","op":"=","value":"true"},{"field":"State","op":"=","value":"working;subsession_working"},{"field":"ProgressPercent","op":">=","value":"100"}]},{"name":"estimateDue","match":"all","conds":[{"field":"isRoot","op":"=","value":"true"},{"field":"State","op":"=","value":"working;subsession_working"},{"field":"progressEstimateDue","op":"=","value":"true"}]},{"name":"intervalDue","match":"all","conds":[{"field":"isRoot","op":"=","value":"true"},{"field":"State","op":"=","value":"working;subsession_working"},{"field":"progressRemindDue","op":"=","value":"true"}]},{"name":"remindUnset","match":"all","conds":[{"field":"isRoot","op":"=","value":"true"},{"field":"State","op":"=","value":"working;subsession_working"},{"field":"ProgressRemindedAt","op":"=","value":"0"}]}]`
}
