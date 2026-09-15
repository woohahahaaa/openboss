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

// 定时器 每隔「周期秒」触发一次，是轮询 / 周期复查类流程的入口。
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

// EYE 活动 是 Agent（插件）侧消息的入口触发点。
func EYE活动() map[string]any {
	return map[string]any{
		"时间":        time.Now().Unix(),
		"主机":        "",
		"agentType": "",
		"会话ID":      "",
		"会话名":       "",
		"事件类型":      "",
		"事件详情":      "",
		"状态":        "",
	}
}
