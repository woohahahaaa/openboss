package nodelogic

import (
	"sync/atomic"
	"time"
)

// 本文件是节点系统新的 Trigger（触发器）节点。
// 真实协议见 center/internal/protocol：插件侧上报统一消息
// EventEnvelope{time, host, agentType, sessionID, sessionName, event{type,
// detail, status}}；定时链路见 intern/poller 的周期驱动。现阶段不接真实
// 数据源（未迁移），函数体只保证接口形状，时间戳是真实时间。

// 定时器：按周期发出触发拍（trigger）。输出本身没有业务数据——「投递即执行
// 信号」：引擎把数据包投到下游输入口这个动作就是执行，下游节点不依赖包内容
// 也能运行（Session Sheet 筛选 只读活动表）。要与「延迟执行」区分：定时器是
// 无征兆的周期拍；延迟执行是被上游数据驱动后「睡 N 秒再继续」。
// - @config 周期秒=30：两次触发之间的间隔秒数
// 输出 JSON：seq / ts
func 定时器(周期秒 int) map[string]any {
	if 周期秒 <= 0 {
		周期秒 = 30
	}
	return map[string]any{
		"node": "定时器",
		"seq": timerSeq.Add(1),
		"ts":  time.Now().Unix(),
	}
}

var timerSeq atomic.Int64

// EYE活动：Agent 插件侧消息入口。
func EYE活动() map[string]any {
	return map[string]any{
		"time":        time.Now().Unix(),
		"host":        "",
		"agentType":   "",
		"sessionID":   "",
		"sessionName": "",
		"eventType":   "",
		"detail":      "",
		"state":       "",
	}
}
