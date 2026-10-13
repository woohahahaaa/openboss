package nodelogic

import (
	"fmt"
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// BossQuiet：执行上游传入的 boss_quiet 事件（用户 /boss <分钟> 或 Agent 设置静默阈值）。
//
// 输出 JSON：action / sessionID / success / detail
//
//	@ui {
//	  "name": "Boss Quiet",
//	  "description": "BossQuiet：执行上游传入的 boss_quiet 事件（用户 /boss <分钟> 或 Agent 设置静默阈值）。",
//	  "params": [
//	    {"name":"data","type":"map[string]any","hasDefault":false,"defaultText":"","role":"in","help":"上游整包 JSON（取其中的 sessionID 定位会话；minutes 为静默分钟数）"}
//	  ],
//	  "layout": [
//	    [{"key":"data","component":"port","label":"上游数据","dir":"in"}],
//	    [{"key":"out","component":"output","label":"动作执行结果","type":"JSON"}]
//	  ]
//	}
func BossQuiet(data map[string]any) map[string]any {
	return bossTool("boss_quiet", data)
}

// BossProgress：执行上游传入的 boss_progress 事件（Agent 上报进度）。
//
// 输出 JSON：action / sessionID / success / detail
//
//	@ui {
//	  "name": "Boss Progress",
//	  "description": "BossProgress：执行上游传入的 boss_progress 事件（Agent 上报进度）。",
//	  "params": [
//	    {"name":"data","type":"map[string]any","hasDefault":false,"defaultText":"","role":"in","help":"上游整包 JSON（sessionID 定位会话；progressPercent 0–100、remainingSeconds 秒）"}
//	  ],
//	  "layout": [
//	    [{"key":"data","component":"port","label":"上游数据","dir":"in"}],
//	    [{"key":"out","component":"output","label":"动作执行结果","type":"JSON"}]
//	  ]
//	}
func BossProgress(data map[string]any) map[string]any {
	return bossTool("boss_progress", data)
}

// bossTool 是三个 boss 工具节点的共享实现（小写开头，扫描器不收录）。cmd 是
// 节点固定认领的工具类型：上游包 eventType 与之不符时返回 nil（不透传），这样
// 画布把一个 boss 事件扇出给三个节点时，只有对应类型的那一个真正执行。
func bossTool(cmd string, data map[string]any) map[string]any {
	if et := jsonField(data, "eventType"); et != "" && et != cmd {
		return nil
	}
	sessionID := jsonField(data, "sessionID")
	ok := true
	detail := fmt.Sprintf("调用 boss 工具：%s（session=%s）", cmd, sessionID)
	if r := base.ActiveRuntime(); r != nil && r.Boss != nil {
		// 透传调用参数：quiet 的 minutes、progress 的 percent/seconds。
		call := map[string]any{}
		if m, present := data["minutes"]; present {
			call["minutes"] = m
		}
		if p, present := data["progressPercent"]; present {
			call["progressPercent"] = p
		}
		if s, present := data["remainingSeconds"]; present {
			call["remainingSeconds"] = s
		}
		ok, detail = r.Boss(cmd, sessionID, call)
		// boss_quiet 只改静默阈值（写 overrides + 活动表），不发任何 wire 帧，
		// wire 层 capture 看不到——节点在这里直接上报，console 才有这一行。
		if cmd == "boss_quiet" {
			base.ReportToDebugConsole("", sessionID, "node_boss_quiet", detail)
		}
	}
	return map[string]any{
		"success":   ok,
		"sessionID": sessionID,
		"agent":     pktAgent(data),
		"hostID":    pktHost(data),
	}
}

// pktAgent / pktHost 从数据包里取身份字段（兼容 agent/agentType/agentID、
// host/hostID 两种拼法；取不到返回空串）。
func pktAgent(data map[string]any) string {
	if v := jsonField(data, "agent"); v != "" {
		return v
	}
	if v := jsonField(data, "agentType"); v != "" {
		return v
	}
	return jsonField(data, "agentID")
}

func pktHost(data map[string]any) string {
	if v := jsonField(data, "host"); v != "" {
		return v
	}
	return jsonField(data, "hostID")
}

// SendReminder：给会话发送一条提醒。
//
// 输出 JSON：action / sessionID / success / detail
//
//	@ui {
//	  "name": "Send Reminder",
//	  "description": "SendReminder：给会话发送一条提醒。",
//	  "params": [
//	    {"name":"data","type":"map[string]any","hasDefault":false,"defaultText":"","role":"in","help":"上游整包 JSON（取其中的 sessionID 定位会话）"},
//	    {"name":"remindSource","type":"string","hasDefault":true,"defaultText":"manual","role":"config","help":"提醒正文来源：supervisor = 设置页的监工提示语文案（发送时按会话渲染变量）/ progress = 设置页的进度汇报提示语文案 / manual = 使用下方提醒文案","enum":["supervisor","progress","manual"]},
//	    {"name":"remindText","type":"string","hasDefault":true,"defaultText":"请汇报当前进度","role":"config","help":"提醒正文（remindSource=manual 时使用）"}
//	  ],
//	  "layout": [
//	    [{"key":"data","component":"port","label":"上游数据","dir":"in"}],
//	    [{"key":"remindSource","component":"dropdown","label":"提醒来源","options":["supervisor","progress","manual"],"default":"manual"}],
//	    [{"key":"remindText","component":"textarea","label":"提醒文案","rows":2,"placeholder":"手填提醒正文；来源选 supervisor / progress 时改用设置页文案","default":"请汇报当前进度","showIf":{"key":"remindSource","equals":"manual"}}],
//	    [{"key":"out","component":"output","label":"动作执行结果","type":"JSON"}]
//	  ]
//	}
func SendReminder(data map[string]any, remindSource string, remindText string) map[string]any {
	sessionID := jsonField(data, "sessionID")
	text := strings.TrimSpace(remindText)
	// 选了内置文案来源时由 runtime 按会话渲染模板；来源为空（旧画布）或
	// 手动输入时沿用手填的提醒文案。
	if src := strings.TrimSpace(remindSource); src != "" && src != "manual" {
		if r := base.ActiveRuntime(); r != nil && r.RemindText != nil {
			if rendered := r.RemindText(src, sessionID); rendered != "" {
				text = rendered
			}
		}
	}
	ok := true
	detail := fmt.Sprintf("向 %s 发送提醒：%s", sessionID, text)
	if r := base.ActiveRuntime(); r != nil && r.SendReminder != nil {
		ok = r.SendReminder(sessionID, text)
		detail = fmt.Sprintf("向 %s 发送提醒：%s（成功=%v）", sessionID, text, ok)
	}
	if r := base.ActiveRuntime(); r != nil && r.Log != nil {
		if ok {
			r.Log(sessionID, activitylog.ActionSendReminding, detail)
		} else {
			r.Log(sessionID, activitylog.ActionTimeoutNoActivity, detail)
		}
	}
	// 输出统一为「动作执行结果」= 布尔成败 + 会话身份；loopCount 原样透传
	//（供发送失败的重试 Loop 计数，包里没有时不影响输出形状）。
	out := map[string]any{
		"success":   ok,
		"sessionID": sessionID,
		"agent":     pktAgent(data),
		"hostID":    pktHost(data),
	}
	if lc, present := data["loopCount"]; present {
		out["loopCount"] = lc
	}
	return out
}
