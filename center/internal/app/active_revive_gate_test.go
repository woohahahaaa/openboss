package app

import (
	"path/filepath"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
	"github.com/woohahahaaa/wogo/center/internal/topologystore"
)

// entry1ReviveFlow 是一张最小可执行画布，复刻入口1 里 agent_tool_call /
// user_text_input 命中的复活链：
//
//	Eye Event → Condition(activeEvent) → Session Sheet(read) →
//	Condition#2(hasChild, 无子会话走 other) → Session Sheet(write State=working)
//
// 这正是「boss stop 与同秒工具调用竞争，会话被自己的工具调用复活」的那条链。
func entry1ReviveFlow() []byte {
	return []byte(`{
		"layoutV": 37,
		"nodes": [
			{"id":"eye","type":"function","data":{"node":{"id":"eye","name":"Eye Event"},"values":{}}},
			{"id":"cls","type":"function","data":{"node":{"id":"cls","name":"Condition"},"values":{"rules":"[{\"name\":\"activeEvent\",\"match\":\"any\",\"conds\":[{\"field\":\"eventType\",\"op\":\"=\",\"value\":\"user_text_input;agent_tool_call\"}]}]"}}},
			{"id":"rd","type":"function","data":{"node":{"id":"rd","name":"Session Sheet"},"values":{"op":"read","matchFields":"sessionID;agent;host","writeFields":"","newValues":""}}},
			{"id":"cchild","type":"function","data":{"node":{"id":"cchild","name":"Condition"},"values":{"rules":"[{\"name\":\"hasChild\",\"match\":\"all\",\"conds\":[{\"field\":\"childSessionIDs\",\"op\":\"notEmpty\",\"value\":\"\"}]}]"}}},
			{"id":"wwork","type":"function","data":{"node":{"id":"wwork","name":"Session Sheet"},"values":{"op":"write","matchFields":"sessionID;agent;host","writeFields":"State;LastValidAt;ReminderedCount","newValues":"working;now;0","createIfMissing":"true"}}}
		],
		"edges": [
			{"id":"e1","source":"eye","target":"cls","sourceHandle":"out","targetHandle":"in:data"},
			{"id":"e2","source":"cls","target":"rd","sourceHandle":"out:activeEvent","targetHandle":"in:data"},
			{"id":"e3","source":"rd","target":"cchild","sourceHandle":"out","targetHandle":"in:data"},
			{"id":"e4","source":"cchild","target":"wwork","sourceHandle":"out:other","targetHandle":"in:data"}
		]
	}`)
}

// newReviveGateway 装配一张真实画布 + 真实活动表，返回网关和表。
func newReviveGateway(t *testing.T) (*nodeEngineGateway, *sheet.Sheet) {
	t.Helper()
	sh := sheet.New(5, nil)
	base.SetSheet(sh)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	t.Cleanup(func() {
		base.SetSheet(nil)
		base.SetRuntime(nil)
	})
	st, err := topologystore.LoadFrom(filepath.Join(t.TempDir(), "topology.json"))
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	st.SetFlow(entry1ReviveFlow())
	return newNodeEngineGateway(st, nil), sh
}

// TestAgentToolCallDoesNotReviveStoppedSession 复现事故：会话已 stopped 后，
// 同秒到达的 inbound agent_tool_call 不得通过画布复活链把它写回 working。
// 走的是 OnActive / hook 共用的 dispatchActiveEvent 派发口。
func TestAgentToolCallDoesNotReviveStoppedSession(t *testing.T) {
	cases := []struct {
		name  string
		state string
		set   func(*sheet.Sheet, string)
	}{
		{"stopped", sheet.StateStopped, func(s *sheet.Sheet, id string) { s.Stop(id, 1100) }},
		{"sick", sheet.StateSick, func(s *sheet.Sheet, id string) { s.MarkSick(id, 1100) }},
		{"remind_failed", sheet.StateRemindFailed, func(s *sheet.Sheet, id string) { s.MarkRemindFailed(id, 1100) }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			g, sh := newReviveGateway(t)
			sh.EnsureNodeForHost("opencode", "h1", "S1", nil)
			tc.set(sh, "S1")

			if handled, err := dispatchActiveEvent(g, sh, map[string]any{
				"sessionID": "S1", "eventType": "agent_tool_call",
				"toolName": "execute", "agent": "opencode", "host": "h1",
			}); err != nil || !handled {
				t.Fatalf("dispatch = (%v, %v), want (true, nil)", handled, err)
			}

			n, _ := sh.Find("S1")
			if n.State != tc.state {
				t.Fatalf("agent_tool_call 复活了已终结会话: state=%q, want %q", n.State, tc.state)
			}
		})
	}
}

// TestUserTextInputStillRevivesStoppedSession 真实用户消息必须仍能复活：闸门
// 只拦 agent_tool_call，不拦 user_text_input。
func TestUserTextInputStillRevivesStoppedSession(t *testing.T) {
	g, sh := newReviveGateway(t)
	sh.EnsureNodeForHost("opencode", "h1", "S1", nil)
	sh.Stop("S1", 1100)

	if handled, err := dispatchActiveEvent(g, sh, map[string]any{
		"sessionID": "S1", "eventType": "user_text_input",
		"agent": "opencode", "host": "h1", "user": true,
	}); err != nil || !handled {
		t.Fatalf("dispatch = (%v, %v), want (true, nil)", handled, err)
	}

	n, _ := sh.Find("S1")
	if n.State != sheet.StateWorking {
		t.Fatalf("用户消息应复活: state=%q, want working", n.State)
	}
}

// TestAgentToolCallOnWorkingSessionStillRunsCanvas 闸门只针对已终结状态：
// working 会话的工具调用照常跑画布（此处画布只写 working，断言状态保持）。
func TestAgentToolCallOnWorkingSessionStillRunsCanvas(t *testing.T) {
	g, sh := newReviveGateway(t)
	sh.EnsureNodeForHost("opencode", "h1", "S1", nil)

	if handled, err := dispatchActiveEvent(g, sh, map[string]any{
		"sessionID": "S1", "eventType": "agent_tool_call",
		"toolName": "read", "agent": "opencode", "host": "h1",
	}); err != nil || !handled {
		t.Fatalf("dispatch = (%v, %v), want (true, nil)", handled, err)
	}

	n, _ := sh.Find("S1")
	if n.State != sheet.StateWorking {
		t.Fatalf("working 会话工具调用后状态=%q, want working", n.State)
	}
}

// TestAgentToolCallCreatesAbsentSession 新会话（表里没有记录）的工具调用不被
// 闸门拦截：画布照常建行并置 working。
func TestAgentToolCallCreatesAbsentSession(t *testing.T) {
	g, sh := newReviveGateway(t)

	if handled, err := dispatchActiveEvent(g, sh, map[string]any{
		"sessionID": "NEW", "eventType": "agent_tool_call",
		"toolName": "write", "agent": "opencode", "host": "h1",
	}); err != nil || !handled {
		t.Fatalf("dispatch = (%v, %v), want (true, nil)", handled, err)
	}

	n, ok := sh.Find("NEW")
	if !ok || n.State != sheet.StateWorking {
		t.Fatalf("新会话工具调用应建行并置 working: ok=%v state=%q", ok, n.State)
	}
}
