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

// 定时器：按周期触发轮询流程。
// - @config 周期秒=30：两次触发之间的间隔秒数
// 输出 JSON：触发序号 / 时间戳
func 定时器(周期秒 int) map[string]any {
	if 周期秒 <= 0 {
		周期秒 = 30
	}
	return map[string]any{
		"node": "定时器",
		"触发序号": timerSeq.Add(1),
		"时间戳":  time.Now().Unix(),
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
