package nodelogic

import (
	"sync/atomic"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/debuglog"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// 本文件是节点系统新的 Trigger（触发器）节点。
// 真实协议见 center/internal/protocol：插件侧上报统一消息
// EventEnvelope{time, host, agentType, sessionID, sessionName, event{type,
// detail, status}}；定时链路见 intern/poller 的周期驱动。现阶段不接真实
// 数据源（未迁移），函数体只保证接口形状，时间戳是真实时间。

// Timer：按周期发出触发拍（trigger）。输出本身没有业务数据——「投递即执行
// 信号」：引擎把数据包投到下游输入口这个动作就是执行，下游节点不依赖包内容
// 也能运行（Session Sheet 筛选 只读活动表）。要与「延迟执行」区分：定时器是
// 无征兆的周期拍；延迟执行是被上游数据驱动后「睡 N 秒再继续」。
// - @config periodSeconds=30：两次触发之间的间隔秒数
// 输出 JSON：seq / ts
func Timer(periodSeconds int) map[string]any {
	if periodSeconds <= 0 {
		periodSeconds = 30
	}
	return map[string]any{
		"node": "Timer",
		"seq":  timerSeq.Add(1),
		"ts":   time.Now().Unix(),
	}
}

var timerSeq atomic.Int64

// EyeEvent：Agent 插件侧消息入口。函数体是面板占位（引擎不调用它——
// runner 把到达的事件包原样传下去）；事件包由 app 的入口分发构造。
func EyeEvent() map[string]any {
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

// eyeEventDebugType 把入口1 事件包的 eventType 映射为统一 debug 日志的
// 语义类型（与 wsserver.inboundType / app.hookDebugType 同一套封闭集）。
// ok=false 表示该事件不进 console（如画布内部合成事件）。
func eyeEventDebugType(eventType string) (string, bool) {
	switch eventType {
	case "user_text_input":
		return debuglog.TypeUserTextInput, true
	case "user_command":
		return debuglog.TypeUserCommand, true
	case "agent_text_output":
		return debuglog.TypeAgentTextOutput, true
	case "agent_tool_call":
		return debuglog.TypeAgentToolCall, true
	case "session_stop":
		return debuglog.TypeSessionStop, true
	case "session_idle":
		return debuglog.TypeSessionIdle, true
	case "session_abort":
		return debuglog.TypeSessionAbort, true
	case "session_deleted":
		return debuglog.TypeSessionDeleted, true
	case "system_notice":
		return debuglog.TypeSessionNotice, true
	case "waiting_decision":
		return debuglog.TypeSessionWaitingDecision, true
	case "boss_quiet":
		return debuglog.TypeToolBoss, true
	case "boss_stop":
		return debuglog.TypeToolBossStop, true
	case "boss_progress":
		return debuglog.TypeToolBossProgress, true
	case "error":
		return debuglog.TypeError, true
	default:
		return "", false
	}
}

// eyeEventDebugDetail 渲染入口1 事件的语义描述（与 WS captureInbound 的
// inboundDetail 同文案，供 console 类型列后的详情展示）。
func eyeEventDebugDetail(eventType, toolName string) string {
	switch eventType {
	case "user_text_input":
		return "用户输入文字"
	case "agent_text_output":
		return "Agent 输出文字"
	case "agent_tool_call":
		if toolName != "" {
			return "调用工具 " + toolName
		}
		return "Agent 调用工具"
	case "session_stop":
		return "收到停止信号，会话已停止"
	case "session_idle":
		return "会话进入空闲，等待用户输入"
	case "session_abort":
		return "收到中止信号，会话已中止"
	case "session_deleted":
		return "会话已删除"
	case "boss_stop":
		return "调用工具 boss_stop"
	case "error":
		return "收到错误上报"
	default:
		return ""
	}
}

// reportEyeEvent 由 runner 在分发入口1 事件时调用：把事件事实直接写进统一
// debug 日志（KindFrame + 语义 type）。上报权威从 wsserver.captureInbound
// 迁到画布入口——console 的入站行即「画布收到并处理的事件」；连接层帧
// （register/heartbeat/conn/门禁）不进画布，仍由 wsserver 原地记账。
func reportEyeEvent(event map[string]any) {
	eventType := jsonField(event, "eventType")
	typ, ok := eyeEventDebugType(eventType)
	if !ok {
		return
	}
	dl := base.DebugLog()
	if dl == nil {
		return
	}
	dl.Append(base.DebugEvent{
		TS:        time.Now().UnixMilli(),
		Direction: debuglog.DirIn,
		Kind:      debuglog.KindFrame,
		Type:      typ,
		SessionID: jsonField(event, "sessionID"),
		Agent:     jsonField(event, "agent"),
		HostID:    jsonField(event, "host"),
		Event:     eventType,
		Detail:    eyeEventDebugDetail(eventType, jsonField(event, "toolName")),
	})
}
