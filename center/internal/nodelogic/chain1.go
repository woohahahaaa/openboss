package nodelogic

// 链一：插件信号进来（事件入口链）。
// 每个函数对应拓扑里的一个节点；本阶段只声明接口（名字 + @in/@config 里的
// 输入/配置），函数体不做任何真实工作，只返回占位 JSON 占住接口形状。

// 接收插件信息 是事件链的起始入口：所有插件发来的帧都从这里接收进来，
// 进入下一个阶段由后续节点按 CID 解读。
// - @in 原始帧：入口参数——插件连接层透传的原始帧（无上游连线）
// 输出 JSON：会话ID / 事件类型 / 主机 / 项目 / 会话名 / 原始帧
func 接收插件信息(原始帧 string) map[string]any {
	return map[string]any{"node": "接收插件信息", "原始帧": 原始帧}
}

// 解读会话信息 拆解 CID 相关的全部信息，供后续节点按字段取用。
// - @in 原始帧：从「接收插件信息」输出的“原始帧”字段取本输入
// 输出 JSON：会话ID / 事件类型 / 主机 / 项目 / 会话名 / 事件参数
func 解读会话信息(原始帧 map[string]any) map[string]any {
	return map[string]any{"node": "解读会话信息"}
}

// 查活动表 去活动表里寻找该 CID。
// - @in 会话ID：从「解读会话信息」输出的“会话ID”字段取本输入
// - @config 数据源=活动表：register 表的数据源
// 输出 JSON：存在 / 当前状态
func 查活动表(会话ID string, 数据源 string) map[string]any {
	return map[string]any{"node": "查活动表"}
}

// 创建会话条目 查活动表未命中时先创建，再走统一改写流程。
// - @in 会话信息：从「查活动表」输出附带的上游信息中取本输入
// 输出 JSON：已创建
func 创建会话条目(会话信息 map[string]any) map[string]any {
	return map[string]any{"node": "创建会话条目"}
}

// 更新活动时间 在表格内把“活动时间”字段改为当前时刻（@now）。
// - @in 会话ID：改哪个会话
// - @config 字段名=活动时间：被改写的小节字段
// - @config 新值=@now：值来源——上游连线传值优先，没有连线时用这里的手动值；
//   @now 表示取当前时刻
// 输出 JSON：已更新
func 更新活动时间(会话ID string, 字段名 string, 新值 string) map[string]any {
	return map[string]any{"node": "更新活动时间"}
}

// 事件判断 按事件类型给后续动作分成五路：恢复运行 / 证明活着 / 标记停止 /
// 标记已删 / 只记日志。
// - @in 事件类型：从「解读会话信息」输出的“事件类型”字段取本输入
// 输出 JSON：分支（五选一）
func 事件判断(事件类型 string) map[string]any {
	return map[string]any{"node": "事件判断"}
}

// 恢复运行 把表格里的“状态”字段改为 running（用户输入 / 工具调用触发）。
// - @in 会话ID：改哪个会话
// - @config 字段名=状态：被改写的字段
// - @config 新值=running：改写后的值
// 输出 JSON：已更新
func 恢复运行(会话ID string, 字段名 string, 新值 string) map[string]any {
	return map[string]any{"node": "恢复运行"}
}

// 证明活着 Agent 输出触发：清错误标记，但不动计时。
// - @in 会话ID：改哪个会话
// - @config 字段名=错误状态：被改写的字段
// - @config 新值=空：清空
// 输出 JSON：已更新
func 证明活着(会话ID string, 字段名 string, 新值 string) map[string]any {
	return map[string]any{"node": "证明活着"}
}

// 标记停止 设置“状态”字段为已停止。
// - @in 会话ID：改哪个会话
// - @config 字段名=状态：被改写的字段
// - @config 新值=已停止：改写后的值
// 输出 JSON：已更新
func 标记停止(会话ID string, 字段名 string, 新值 string) map[string]any {
	return map[string]any{"node": "标记停止"}
}

// 标记已删 设置“状态”字段为已删除（存在/查无/宽限共用）。
// - @in 会话ID：改哪个会话
// - @config 字段名=状态：被改写的字段
// - @config 新值=已删除：改写后的值
// 输出 JSON：已更新
func 标记已删(会话ID string, 字段名 string, 新值 string) map[string]any {
	return map[string]any{"node": "标记已删"}
}

// 只记日志 事件类型不属于以上任何分支时只写一条日志。
// - @in 内容：从「事件判断」输出侧附带的事件原文取本输入
// 输出 JSON：已记录
func 只记日志(内容 string) map[string]any {
	return map[string]any{"node": "只记日志"}
}

// 判断静默 计算距离上次活动是否已超过静默阈值（幂等：提醒队列去重）。
// - @in 上次活动时间：从「更新活动时间」（或轮询链）输出取本输入
// - @config 静默阈值秒=300：超过该秒数视为静默
// 输出 JSON：超过 / 已静默秒
func 判断静默(上次活动时间 string, 静默阈值秒 string) map[string]any {
	return map[string]any{"node": "判断静默"}
}

// 加入提醒队列 把会话交给提醒派发流程（队列按会话去重）。
// - @in 会话ID：要提醒哪个会话
// 输出 JSON：已入队
func 加入提醒队列(会话ID string) map[string]any {
	return map[string]any{"node": "加入提醒队列"}
}

// 判断提醒上限 对照该会话已发的提醒次数和全局上限。
// - @in 已提醒次数：从「发提醒」链路统计取本输入
// - @config 最大提醒次数=5：每个会话最多提醒几轮
// 输出 JSON：达到上限 / 已提醒次数
func 判断提醒上限(已提醒次数 string, 最大提醒次数 string) map[string]any {
	return map[string]any{"node": "判断提醒上限"}
}

// 发送提醒 向插件侧发提醒文案（先经过单元格模板渲染）。
// - @in 会话ID：发给谁
// - @config 提醒文案=请汇报当前进度：默认文案
// 输出 JSON：成功 / 失败
func 发送提醒(会话ID string, 提醒文案 string) map[string]any {
	return map[string]any{"node": "发送提醒"}
}

// 发送中止 达到提醒上限后向插件侧发终止型信号。
// - @in 会话ID：发给谁
// 输出 JSON：已中止
func 发送中止(会话ID string) map[string]any {
	return map[string]any{"node": "发送中止"}
}

// 标记异常 设置“状态”字段为异常（新一轮信号可复活）。
// - @in 会话ID：改哪个会话
// - @config 字段名=状态：被改写的字段
// - @config 新值=异常：改写后的值
// 输出 JSON：已更新
func 标记异常(会话ID string, 字段名 string, 新值 string) map[string]any {
	return map[string]any{"node": "标记异常"}
}
