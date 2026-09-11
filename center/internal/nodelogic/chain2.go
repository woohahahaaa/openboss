package nodelogic

// 链二：定时轮询兜底（每轮整表复查，防漏）。
// 与链一共用「标记已删」「标记异常」「判断静默」节点；轮询动作全部幂等。

// 定时器 每 N 秒触发一轮整表复查，是轮询链的起始入口。
// - @config 周期秒=30：两次触发之间的间隔
// 输出 JSON：触发序号
func 定时器(周期秒 string) map[string]any {
	return map[string]any{"node": "定时器"}
}

// 收会话列表 从活动表批量收集一轮需要复查的会话 ID。
// - @in 触发信号：从「定时器」输出取本输入
// 输出 JSON：会话ID列表
func 收会话列表(触发信号 string) map[string]any {
	return map[string]any{"node": "收会话列表"}
}

// 问存在性 向插件侧逐个会话发查询，只问“还在不在”。
// - @in 会话ID：从「收会话列表」输出取本输入
// 输出 JSON：正常 / 已归档
func 问存在性(会话ID string) map[string]any {
	return map[string]any{"node": "问存在性"}
}

// 更新查询状态 把本轮查询结果写回“查询状态”字段，顺带自愈删除/异常。
// - @in 会话ID：写哪个会话
// - @in 正常：从「问存在性」输出的“正常”字段取本输入
// - @config 字段名=查询状态：被改写的字段
// 输出 JSON：已更新
func 更新查询状态(会话ID string, 正常 string, 字段名 string) map[string]any {
	return map[string]any{"node": "更新查询状态"}
}

// 冻结计算 复查树形：有正在运行子会话的父会话暂停计时。
// - @in 会话ID列表：从「收会话列表」输出取本输入
// 输出 JSON：已冻结
func 冻结计算(会话ID列表 string) map[string]any {
	return map[string]any{"node": "冻结计算"}
}
