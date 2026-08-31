// Inbound-frame activity capture (EYE/_design/progress-report.md §2 + user:
// "every bridge event Center receives must surface in the activity log").
//
// inboundActivityRecord logs EVERY inbound eye frame at the very top of
// dispatch — before selection gates and business handling — so the activity
// log shows every event that arrived, even when a later gate (e.g.
// isSelectedConn) or a business decision (e.g. root-only progress) drops the
// frame's business treatment. Frames with a known semantic get a stable
// activitylog action + human detail; anything else falls back to
// ActionFrameReceived carrying the raw frame type, exactly like the debug
// console's capture-inbound pattern.
package app

import (
	"encoding/json"
	"fmt"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// inboundActivityRecord records one "Center received this frame" activity
// entry for the frame's session. Frames without a sessionID (heartbeat) and
// frames whose receipt is already covered by a dedicated decision record
// (acks, error frames) are skipped here.
func inboundActivityRecord(log *EventLog, sh *sheet.Sheet, reminderLimit int, env protocol.Envelope) {
	sessionID := rawPayloadSessionID(env.Payload)
	if sessionID == "" {
		return
	}
	action, detail := inboundActivityAction(env)
	if action == "" {
		return
	}
	recordSessionActivity(log, sh, reminderLimit, sessionID, action, detail)
}

// rawPayloadSessionID probes the common sessionID field without decoding the
// frame fully.
func rawPayloadSessionID(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var probe struct {
		SessionID string `json:"sessionID"`
	}
	if json.Unmarshal(raw, &probe) == nil {
		return probe.SessionID
	}
	return ""
}

// inboundActivityAction maps an inbound frame to its stable activitylog
// action and a human-readable detail. Empty action means "already covered by
// a dedicated decision record elsewhere" and skips the entry.
func inboundActivityAction(env protocol.Envelope) (action, detail string) {
	switch env.Type {
	case protocol.FrameEventActive:
		var p protocol.ActivePayload
		if json.Unmarshal(env.Payload, &p) == nil {
			switch {
			case p.Tool:
				return activitylog.ActionSessionActive, "会话活跃：正在调用工具"
			case p.User:
				return activitylog.ActionSessionActive, "会话活跃：用户正在输入"
			default:
				return activitylog.ActionSessionActive, "会话活跃"
			}
		}
		return activitylog.ActionSessionActive, "会话活跃"
	case protocol.FrameEventStop:
		return activitylog.ActionSessionStopped, "会话停止"
	case protocol.FrameEventAbort:
		return activitylog.ActionSessionAborted, "会话中止（原生中断）"
	case protocol.FrameEventIdle:
		return activitylog.ActionSessionIdle, "会话空闲（本轮完成，等待输入）"
	case protocol.FrameEventDeleted:
		return activitylog.ActionSessionDeleted, "会话已删除"
	case protocol.FrameEventCommand:
		var p protocol.CommandPayload
		if json.Unmarshal(env.Payload, &p) == nil {
			if p.Args != "" {
				return activitylog.ActionUserInputCommand, fmt.Sprintf("/%s %s", p.Command, p.Args)
			}
			return activitylog.ActionUserInputCommand, fmt.Sprintf("/%s", p.Command)
		}
		return activitylog.ActionUserInputCommand, "用户输入命令"
	case protocol.FrameEventSessionInfo:
		var p protocol.SessionInfoPayload
		if json.Unmarshal(env.Payload, &p) == nil && p.Title != "" {
			return activitylog.ActionSessionInfo, fmt.Sprintf("会话信息（新标题）：%s", clip(p.Title, 120))
		}
		return activitylog.ActionSessionInfo, "会话信息已更新"
	case protocol.FrameEventSystemNotice:
		var p protocol.SystemNoticePayload
		if json.Unmarshal(env.Payload, &p) == nil && p.Notice != "" {
			return activitylog.ActionSystemNotice, fmt.Sprintf("系统提示：%s", clip(p.Notice, 120))
		}
		return activitylog.ActionSystemNotice, "收到系统提示"
	case protocol.FrameEventWaitingDecision:
		var p protocol.WaitingDecisionPayload
		if json.Unmarshal(env.Payload, &p) == nil {
			sk := "可跳过"
			if !p.Skippable {
				sk = "不可跳过"
			}
			return activitylog.ActionWaitingDecision, fmt.Sprintf("等待用户决策 type=%s（%s）", p.Type, sk)
		}
		return activitylog.ActionWaitingDecision, "等待用户决策"
	case protocol.FrameToolBoss:
		var p protocol.BossToolPayload
		if json.Unmarshal(env.Payload, &p) == nil {
			return activitylog.ActionUserInputCommand, fmt.Sprintf("用户输入命令 /boss %d", p.Minutes)
		}
		return activitylog.ActionUserInputCommand, "调用 boss 工具"
	case protocol.FrameToolBossStop:
		return activitylog.ActionAgentToolCall, "调用工具 boss_stop"
	case protocol.FrameToolBossProgress:
		var p protocol.BossProgressToolPayload
		if json.Unmarshal(env.Payload, &p) == nil {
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
	case protocol.FrameSendMessageAck, protocol.FrameAbortAck, protocol.FrameError,
		protocol.FrameAgentMdSetAck, protocol.FrameAgentMdCheckAck:
		return "", ""
	default:
		return activitylog.ActionFrameReceived, fmt.Sprintf("收到入站帧 %s（原始信息）", env.Type)
	}
}
