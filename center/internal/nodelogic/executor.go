package nodelogic

import "fmt"

// 执行器 按动作类型对会话执行某类动作。
// - @in 数据：上游整包 JSON（取其中的 sessionID 定位会话）
//   - @config 动作类型=发送提醒：要执行的动作
//     @options 动作类型=发送提醒|发送中止|写入日志|加入提醒队列|删除记录
//   - @config 提醒文案=请汇报当前进度：发送提醒类动作的正文
//   - @config 日志内容=：写入日志类动作的正文
//
// 输出 JSON：动作 / sessionID / 成功 / 详情
func 执行器(数据 map[string]any, 动作类型 string, 提醒文案 string, 日志内容 string) map[string]any {
	sessionID := jsonField(数据, "sessionID")
	if 动作类型 == "" {
		动作类型 = "发送提醒"
	}
	var 详情 string
	switch 动作类型 {
	case "发送提醒":
		详情 = fmt.Sprintf("向 %s 发送提醒：%s", sessionID, 提醒文案)
	case "发送中止":
		详情 = fmt.Sprintf("向 %s 发送中止信号", sessionID)
	case "写入日志":
		详情 = fmt.Sprintf("为 %s 写入日志：%s", sessionID, 日志内容)
	case "加入提醒队列":
		详情 = fmt.Sprintf("把 %s 加入提醒队列", sessionID)
	case "删除记录":
		详情 = fmt.Sprintf("从活动表删除 %s 的记录", sessionID)
	default:
		详情 = fmt.Sprintf("未知动作 %q", 动作类型)
	}
	return map[string]any{
		"动作":      动作类型,
		"sessionID": sessionID,
		"成功":      true,
		"详情":       详情,
	}
}
