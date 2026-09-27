package nodelogic

import (
	"fmt"
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// 调用boss工具：执行上游传入的 boss 命令。
// @name 执行 boss 工具
// - @in 数据：上游整包 JSON（取其中的 sessionID 定位会话，eventType 标识命令）
//
// 输出 JSON：action / sessionID / success / detail
func 调用boss工具(数据 map[string]any) map[string]any {
	sessionID := jsonField(数据, "sessionID")
	cmd := jsonField(数据, "eventType")
	ok := true
	detail := fmt.Sprintf("调用 boss 工具：%s（session=%s）", cmd, sessionID)
	if r := base.ActiveRuntime(); r != nil && r.Boss != nil {
		// 透传调用参数：quiet 的 minutes、progress 的 percent/seconds。
		call := map[string]any{}
		if m, present := 数据["minutes"]; present {
			call["minutes"] = m
		}
		if p, present := 数据["progressPercent"]; present {
			call["progressPercent"] = p
		}
		if s, present := 数据["remainingSeconds"]; present {
			call["remainingSeconds"] = s
		}
		ok, detail = r.Boss(cmd, sessionID, call)
	}
	return map[string]any{
		"action":        "调用boss工具",
		"sessionID": sessionID,
		"success":        ok,
		"detail":        detail,
	}
}

// 发送提醒：给会话发送一条提醒。
// - @in 数据：上游整包 JSON（取其中的 sessionID 定位会话）
//   - @config 提醒来源=手动输入：提醒正文来源：监工提示语 = 设置页的监工提示语文案（发送时按会话渲染变量）/ 进度汇报提示语 = 设置页的进度汇报提示语文案 / 手动输入 = 使用下方提醒文案
//     @options 提醒来源=监工提示语|进度汇报提示语|手动输入
//   - @config 提醒文案=请汇报当前进度：提醒正文（提醒来源=手动输入 时使用）
//
// 输出 JSON：action / sessionID / success / detail
func 发送提醒(数据 map[string]any, 提醒来源 string, 提醒文案 string) map[string]any {
	sessionID := jsonField(数据, "sessionID")
	text := strings.TrimSpace(提醒文案)
	// 选了内置文案来源时由 runtime 按会话渲染模板；来源为空（旧画布）或
	// 手动输入时沿用手填的提醒文案。
	if src := strings.TrimSpace(提醒来源); src != "" && src != "手动输入" {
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
		"action":        "发送提醒",
		"sessionID": sessionID,
		"success":        ok,
		"detail":        detail,
	}
}
