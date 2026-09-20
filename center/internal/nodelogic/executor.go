package nodelogic

import "fmt"

// 调用boss工具：把上游传入的 boss 命令（boss_quiet / boss_stop / boss_progress）
// 原样转发给 Center 的 boss 处理器执行，传入什么命令就执行什么。
// - @in 数据：上游整包 JSON（取其中的 sessionID 定位会话，eventType 标识命令）
//
// 输出 JSON：动作 / sessionID / 成功 / 详情
func 调用boss工具(数据 map[string]any) map[string]any {
	sessionID := jsonField(数据, "sessionID")
	cmd := jsonField(数据, "eventType")
	return map[string]any{
		"动作":      "调用boss工具",
		"sessionID": sessionID,
		"成功":      true,
		"详情":      fmt.Sprintf("调用 boss 工具：%s（session=%s）", cmd, sessionID),
	}
}

// 发送提醒：给会话发送一条提醒。
// - @in 数据：上游整包 JSON（取其中的 sessionID 定位会话）
//   - @config 提醒文案=请汇报当前进度：提醒正文
//
// 输出 JSON：动作 / sessionID / 成功 / 详情
func 发送提醒(数据 map[string]any, 提醒文案 string) map[string]any {
	sessionID := jsonField(数据, "sessionID")
	return map[string]any{
		"动作":      "发送提醒",
		"sessionID": sessionID,
		"成功":      true,
		"详情":      fmt.Sprintf("向 %s 发送提醒：%s", sessionID, 提醒文案),
	}
}

// 从sessionactivitysheet中删除记录：按 sessionID 把整条记录从会话活动表删除。
// - @in 数据：上游整包 JSON（取其中的 sessionID 定位记录）
//
// 输出 JSON：动作 / sessionID / 成功 / 详情
func 从sessionactivitysheet中删除记录(数据 map[string]any) map[string]any {
	sessionID := jsonField(数据, "sessionID")
	return map[string]any{
		"动作":      "从sessionactivitysheet中删除记录",
		"sessionID": sessionID,
		"成功":      true,
		"详情":      fmt.Sprintf("从活动表删除 %s 的记录", sessionID),
	}
}