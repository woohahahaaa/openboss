package nodelogic

import (
	"encoding/json"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// TestV66Canvas v66 默认图复核（入口2 重查环搬进循环#0 内部）：
//  1. 一直查不到 → 循环内记 3 次 → 跳出写 deleted。
//  2. 初次查不到、重查查到 → 出循环走命中处理（重置计数、保持 working）。
//  3. 入口1/入口3 快速回归。
func TestV66Canvas(t *testing.T) {
	path := os.Getenv("LAYOUT_FLOW")
	if path == "" {
		t.Skip("LAYOUT_FLOW not set")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read flow: %v", err)
	}
	var doc map[string]any
	_ = json.Unmarshal(raw, &doc)
	if nodes, ok := doc["nodes"].([]any); ok {
		for _, it := range nodes {
			n, _ := it.(map[string]any)
			d, _ := n["data"].(map[string]any)
			v, _ := d["values"].(map[string]any)
			if v != nil {
				if _, ok := v["delaySeconds"]; ok {
					v["delaySeconds"] = "0.05"
				}
			}
		}
	}
	patched, _ := json.Marshal(doc)
	newEng := func() *base.Engine {
		eng, err := base.NewEngine(patched, NodeRunner)
		if err != nil {
			t.Fatalf("NewEngine: %v", err)
		}
		return eng
	}

	// 1) 一直查不到：初次 +1 → 循环内再 +2 → 第 3 次跳出 → deleted。
	sh1 := sheet.New(5, nil)
	sh1.EnsureNodeForHost("opencode", "h1", "S1", nil)
	base.SetRuntime(&base.Runtime{
		Sheet: sh1,
		QuerySession: func(host, agent, sid string) (string, string, map[string]string) {
			return "not_found", "detail", nil
		},
	})
	base.EditSheet(base.SheetOption{Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "S1", WriteField: "State", NewValue: "working", Mode: "writeThenRead"})
	if err := newEng().RunPollResult(map[string]any{}); err != nil {
		t.Fatalf("RunPollResult: %v", err)
	}
	time.Sleep(1500 * time.Millisecond)
	if n, _ := sh1.Find("S1"); n.State != sheet.StateDeleted {
		t.Fatalf("一直查不到应写 deleted，got %q（streak=%d）", n.State, n.NotFoundStreak)
	}

	// 2) 重查查到：初次 not_found（+1）→ 循环内重查 ok → 出循环 → 计数清零。
	sh2 := sheet.New(5, nil)
	sh2.EnsureNodeForHost("opencode", "h1", "S2", nil)
	calls := 0
	base.SetRuntime(&base.Runtime{
		Sheet: sh2,
		QuerySession: func(host, agent, sid string) (string, string, map[string]string) {
			calls++
			if calls == 1 {
				return "not_found", "first", nil
			}
			return "ok", "found-later", map[string]string{"title": "任务T", "model": "m2", "project": "/p2"}
		},
	})
	base.EditSheet(base.SheetOption{Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: "S2", WriteField: "State", NewValue: "working", Mode: "writeThenRead"})
	if err := newEng().RunPollResult(map[string]any{}); err != nil {
		t.Fatalf("RunPollResult(found-later): %v", err)
	}
	time.Sleep(1500 * time.Millisecond)
	n2, _ := sh2.Find("S2")
	if n2.State != sheet.StateWorking {
		t.Fatalf("重查查到应保持 working，got %q", n2.State)
	}
	if n2.NotFoundStreak != 0 || n2.NotFoundStreakAt != 0 {
		t.Fatalf("重查查到应清零计数：streak=%d at=%d", n2.NotFoundStreak, n2.NotFoundStreakAt)
	}
	if n2.SessionName != "任务T" || n2.Model != "m2" {
		t.Fatalf("查到后的会话事实应写回：name=%q model=%q", n2.SessionName, n2.Model)
	}
	if calls < 2 {
		t.Fatalf("应有重查（calls=%d）", calls)
	}

	// 3) 入口1：agent_text_output 复活写（Constant#2 宏）+ 入口3 轮询兜底。
	sh3 := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh3})
	base.SetSheet(sh3)
	if err := newEng().Run(map[string]any{
		"eventType": "agent_text_output", "sessionID": "A1", "agent": "opencode", "host": "h1",
		"sessionName": "任务X", "model": "m1",
	}); err != nil {
		t.Fatalf("Run(agent_text_output): %v", err)
	}
	if a1, ok := sh3.Find("A1"); !ok || a1.State != "working" || a1.SessionName != "任务X" {
		t.Fatalf("入口1 写路径异常：ok=%v %+v", ok, a1)
	}
	base.SetSheet(nil)

	sh4 := sheet.New(5, nil)
	sh4.EnsureNodeForHost("opencode", "h1", "P", nil)
	pct := 100
	sh4.UpdateProgress("P", &pct, nil)
	sh4.SetProgressRemindedAt("P", time.Now().Unix())
	base.SetRuntime(&base.Runtime{Sheet: sh4})
	base.SetSheet(sh4)
	if err := newEng().RunPoll(map[string]any{}); err != nil {
		t.Fatalf("RunPoll(progressFull): %v", err)
	}
	time.Sleep(600 * time.Millisecond)
	if p, _ := sh4.Find("P"); p.State != sheet.StateStopped {
		t.Fatalf("入口3 轮询兜底应落 stopped，got %q", p.State)
	}
	base.SetSheet(nil)
	base.SetRuntime(nil)
	_ = fmt.Sprint()
}
