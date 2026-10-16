// Inbound-frame activity capture (EYE/_design/progress-report.md §2 + user:
// "every bridge event Center receives must surface in the activity log").
//
// inboundActivityRecord logs EVERY inbound unified envelope at the very top
// of dispatch — before selection gates and business handling — so the
// activity log shows every event that arrived, even when a later gate (e.g.
// isSelectedConn) or a business decision (e.g. root-only progress) drops the
// frame's business treatment. Events with a known semantic get a stable
// activitylog action + human detail; anything else falls back to
// ActionFrameReceived carrying the raw event type, exactly like the debug
// console's capture-inbound pattern.
package app

import (
	"fmt"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// inboundActivityRecord records one "Center received this event" activity
// entry for the envelope's session. Frames without a sessionID (heartbeat,
// register) and frames whose receipt is already covered by a dedicated
// decision record (acks, error frames) are skipped here.
func inboundActivityRecord(log *EventLog, sh *sheet.Sheet, reminderLimit int, env protocol.EventEnvelope) {
	sessionID := env.SessionID
	if sessionID == "" {
		return
	}
	action, detail := inboundActivityAction(env)
	if action == "" {
		return
	}
	recordSessionActivity(log, sh, reminderLimit, sessionID, action, detail)
}

// inboundActivityAction maps a unified envelope to its stable activitylog
// action and a human-readable detail. Empty action means "already covered by
// a dedicated decision record elsewhere" and skips the entry. The label
// mapping uses the 19 new unified EYE → Center event types while keeping the
// original Chinese semantics.
func inboundActivityAction(env protocol.EventEnvelope) (action, detail string) {
	d, err := env.Event.DetailObject()
	if err != nil {
		return activitylog.ActionFrameReceived, fmt.Sprintf("收到入站帧 %s（原始信息）", env.Event.Type)
	}
	switch env.Event.Type {
	case protocol.EventUserTextInput:
		return activitylog.ActionSessionActive, "会话活跃：用户正在输入"
	case protocol.EventUserCommand:
		var p protocol.CommandDetail
		if d.Parse(&p) == nil {
			if len(p.Args) > 0 {
				return activitylog.ActionUserInputCommand, fmt.Sprintf("/%s %s", p.Command, joinArgs(p.Args))
			}
			return activitylog.ActionUserInputCommand, fmt.Sprintf("/%s", p.Command)
		}
		return activitylog.ActionUserInputCommand, "用户输入命令"
	case protocol.EventAgentTextOutput:
		return activitylog.ActionAgentOutputText, "Agent 输出文字"
	case protocol.EventAgentSystemInfo:
		// System notice (failed turn / provider error): log-only, recorded as
		// Session 系统信息. It never counts as activity.
		var p protocol.AgentSystemInfoDetail
		if d.Parse(&p) == nil {
			switch {
			case p.Reason != "" && p.Message != "":
				return activitylog.ActionSystemInformation, fmt.Sprintf("Agent 系统信息：%s：%s", p.Reason, p.Message)
			case p.Message != "":
				return activitylog.ActionSystemInformation, fmt.Sprintf("Agent 系统信息：%s", p.Message)
			case p.Reason != "":
				return activitylog.ActionSystemInformation, fmt.Sprintf("Agent 系统信息：%s", p.Reason)
			}
		}
		return activitylog.ActionSystemInformation, "Agent 系统信息"
	case protocol.EventAgentToolCall:
		var p protocol.ActiveToolDetail
		if d.Parse(&p) == nil && p.ToolName != "" {
			return activitylog.ActionAgentToolCall, fmt.Sprintf("调用工具 %s", p.ToolName)
		}
		return activitylog.ActionAgentToolCall, "Agent 调用工具"
	case protocol.EventSessionAbort:
		return activitylog.ActionSessionAborted, "会话中止（原生中断）"
	case protocol.EventSessionIdle:
		return activitylog.ActionSessionIdle, "会话空闲（本轮完成，等待输入）"
	case protocol.EventSessionDeleted:
		return activitylog.ActionSessionDeleted, "会话已删除"
	case protocol.EventBossQuiet:
		var p protocol.BossQuietDetail
		if d.Parse(&p) == nil {
			return activitylog.ActionUserInputCommand, fmt.Sprintf("用户输入命令 /boss %d", p.Minutes)
		}
		return activitylog.ActionUserInputCommand, "调用 boss 工具"
	case protocol.EventBossStop:
		return activitylog.ActionAgentToolCall, "调用工具 boss_stop"
	case protocol.EventBossProgress:
		var p protocol.BossProgressDetail
		if d.Parse(&p) == nil {
			switch {
			case p.ProgressPercent == nil && p.RemainingSeconds == nil:
				return activitylog.ActionAgentToolCall, "调用工具 boss_progress：skip（快速项目，不跟踪进度；提醒计时已重置）"
			case p.ProgressPercent == nil:
				return activitylog.ActionAgentToolCall, fmt.Sprintf("调用工具 boss_progress：剩余 %s（无完成度）", formatRemaining(*p.RemainingSeconds))
			case p.RemainingSeconds == nil:
				return activitylog.ActionAgentToolCall, fmt.Sprintf("调用工具 boss_progress：%d%%（无时间预估）", *p.ProgressPercent)
			default:
				return activitylog.ActionAgentToolCall, fmt.Sprintf("调用工具 boss_progress：%d%% 剩余 %s", *p.ProgressPercent, formatRemaining(*p.RemainingSeconds))
			}
		}
		return activitylog.ActionAgentToolCall, "调用工具 boss_progress"
	case protocol.EventAck, protocol.EventError:
		return "", ""
	default:
		return activitylog.ActionFrameReceived, fmt.Sprintf("收到入站事件 %s（原始信息）", env.Event.Type)
	}
}

// joinArgs joins a user-command arg slice into the single spaced string the
// activity log shows (empty slice → "").
func joinArgs(args []string) string {
	out := ""
	for i, a := range args {
		if i > 0 {
			out += " "
		}
		out += a
	}
	return out
}
