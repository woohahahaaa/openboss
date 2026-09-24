package nodelogic

import (
	"fmt"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// 调用boss工具：执行上游传入的 boss 命令。
// - @in 数据：上游整包 JSON（取其中的 sessionID 定位会话，eventType 标识命令）
//
// 输出 JSON：动作 / sessionID / 成功 / 详情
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
		"动作":        "调用boss工具",
		"sessionID": sessionID,
		"成功":        ok,
		"详情":        detail,
	}
}

// 发送提醒：给会话发送一条提醒。
// - @in 数据：上游整包 JSON（取其中的 sessionID 定位会话）
//   - @config 提醒文案=请汇报当前进度：提醒正文
//
// 输出 JSON：动作 / sessionID / 成功 / 详情
func 发送提醒(数据 map[string]any, 提醒文案 string) map[string]any {
	sessionID := jsonField(数据, "sessionID")
	ok := true
	detail := fmt.Sprintf("向 %s 发送提醒：%s", sessionID, 提醒文案)
	if r := base.ActiveRuntime(); r != nil && r.SendReminder != nil {
		ok = r.SendReminder(sessionID, 提醒文案)
		detail = fmt.Sprintf("向 %s 发送提醒：%s（成功=%v）", sessionID, 提醒文案, ok)
	}
	if r := base.ActiveRuntime(); r != nil && r.Log != nil {
		if ok {
			r.Log(sessionID, activitylog.ActionSendReminding, detail)
		} else {
			r.Log(sessionID, activitylog.ActionTimeoutNoActivity, detail)
		}
	}
	return map[string]any{
		"动作":        "发送提醒",
		"sessionID": sessionID,
		"成功":        ok,
		"详情":        detail,
	}
}
