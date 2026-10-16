package nodelogic

import (
	"github.com/woohahahaaa/wogo/center/internal/debuglog"
)

// 本文件是事件链路的 debug 语义映射辅助（与 wsserver.inboundType /
// app.hookDebugType 同一套封闭集），供 console 的事件类型/详情展示。
//
// 老的可放置触发节点 Timer / EyeEvent 已删除：触发器改为触发器容器
// （Trigger: Timer / Trigger: Eye Event，见 triggerscope.go），引擎只在内部
// 为旧存档保留名字兜底——这里不再有触发节点函数。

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
	case "agent_system_info":
		return debuglog.TypeAgentSystemInfo, true
	case "session_idle":
		return debuglog.TypeSessionIdle, true
	case "session_abort":
		return debuglog.TypeSessionAbort, true
	case "session_deleted":
		return debuglog.TypeSessionDeleted, true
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
	case "agent_system_info":
		return "Agent 系统信息"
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
