package nodelogic

import "fmt"

// 执行器 按「动作类型」向 Agent 侧执行某类动作（对应 sub function 那套）。
// - @in 会话ID：作用到哪个会话
//   - @config 动作类型=发送提醒：要执行的动作
//     @options 动作类型=发送提醒|发送中止|写入日志|加入提醒队列|删除记录
//   - @config 提醒文案=请汇报当前进度：发送提醒类动作的正文
//   - @config 日志内容=：写入日志类动作的正文
//
// 输出 JSON：动作 / 会话ID / 成功 / 详情
func 执行器(会话ID string, 动作类型 string, 提醒文案 string, 日志内容 string) map[string]any {
	if 动作类型 == "" {
		动作类型 = "发送提醒"
	}
	var 详情 string
	switch 动作类型 {
	case "发送提醒":
		详情 = fmt.Sprintf("向 %s 发送提醒：%s", 会话ID, 提醒文案)
	case "发送中止":
		详情 = fmt.Sprintf("向 %s 发送中止信号", 会话ID)
	case "写入日志":
		详情 = fmt.Sprintf("为 %s 写入日志：%s", 会话ID, 日志内容)
	case "加入提醒队列":
		详情 = fmt.Sprintf("把 %s 加入提醒队列", 会话ID)
	case "删除记录":
		详情 = fmt.Sprintf("从活动表删除 %s 的记录", 会话ID)
	default:
		详情 = fmt.Sprintf("未知动作 %q", 动作类型)
	}
	return map[string]any{
		"动作":   动作类型,
		"会话ID": 会话ID,
		"成功":   true,
		"详情":   详情,
	}
}
