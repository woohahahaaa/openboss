package nodelogic

import (
	"fmt"
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// BossTool：执行上游传入的 boss 命令。
// - @in data：上游整包 JSON（取其中的 sessionID 定位会话，eventType 标识命令）
//
// 输出 JSON：action / sessionID / success / detail
func BossTool(data map[string]any) map[string]any {
	sessionID := jsonField(data, "sessionID")
	cmd := jsonField(data, "eventType")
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
		"action":    "bossTool",
		"sessionID": sessionID,
		"success":   ok,
		"detail":    detail,
	}
}

// SendReminder：给会话发送一条提醒。
// - @in data：上游整包 JSON（取其中的 sessionID 定位会话）
//   - @config remindSource=manual：提醒正文来源：supervisor = 设置页的监工提示语文案（发送时按会话渲染变量）/ progress = 设置页的进度汇报提示语文案 / manual = 使用下方提醒文案
//     @options remindSource=supervisor|progress|manual
//   - @config remindText=请汇报当前进度：提醒正文（remindSource=manual 时使用）
//
// 输出 JSON：action / sessionID / success / detail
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
	return map[string]any{
		"action":    "sendReminder",
		"sessionID": sessionID,
		"success":   ok,
		"detail":    detail,
	}
}
