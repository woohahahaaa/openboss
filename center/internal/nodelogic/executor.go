package nodelogic

import (
	"fmt"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// 调用boss工具：把上游传入的 boss 命令（boss_quiet / boss_stop / boss_progress）
// 原样转给 Center 的真实处理（app 装配的 Runtime.Boss），传入什么命令就执行什么。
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
		"动作":      "调用boss工具",
		"sessionID": sessionID,
		"成功":      ok,
		"详情":      detail,
	}
}

// 发送提醒：给会话发送一条提醒（真实路径 = 配对 eye 发送 + 活动日志记录）。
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
		"动作":      "发送提醒",
		"sessionID": sessionID,
		"成功":      ok,
		"详情":      detail,
	}
}

// 从会话活动表中删除记录：按匹配字段（默认 sessionID;agent;host）把
// 整条记录从会话活动表删除（真实 Remove）。
// - @in 数据：上游整包 JSON（含匹配字段对应的键）
//   - @config 匹配字段=sessionID;agent;host：定位记录的字段名，分号分隔
//     多个则 AND 全等匹配；留空字段 = 通配
//
// 输出 JSON：动作 / sessionID / 成功 / 详情
func 从会话活动表中删除记录(数据 map[string]any, 匹配字段 string) map[string]any {
	locate, sessionID := locateFrom(数据, 匹配字段)
	target := sessionID
	if r := base.ActiveRuntime(); r != nil && len(locate) > 0 && r.Sheet != nil {
		if n, found := r.Sheet.FindWhere(locate["hostID"], locate["agentID"], locate["sessionID"]); found {
			target = n.SessionID
		} else {
			target = ""
		}
	}
	detail := fmt.Sprintf("从活动表删除 %s 的记录", target)
	if target == "" && base.ActiveRuntime() != nil {
		detail = fmt.Sprintf("从活动表删除 %s 的记录（未命中，跳过）", sessionID)
	}
	if r := base.ActiveRuntime(); r != nil && target != "" {
		if r.RemoveSession != nil {
			r.RemoveSession(target)
		}
		if r.Log != nil {
			r.Log(target, activitylog.ActionSessionDeleted, detail)
		}
	}
	return map[string]any{
		"动作":      "从会话活动表中删除记录",
		"sessionID": target,
		"成功":      true,
		"详情":      detail,
	}
}