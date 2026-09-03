// Debug capture helpers for the WOGO Center debug window (EYE/Debug.md).
//
// Everything here is strictly observational. The capture hooks run at points
// where Center already makes its routing/decision choices and only record
// what happened; they never alter selection, paired-eye ownership,
// debounce, takeover, routing, or any other business state. When the debug
// log is nil or capture is disabled, every helper is a no-op, and the log's
// Append never blocks the dispatch path.
package wsserver

import (
	"encoding/json"
	"fmt"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/debuglog"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// commandEventName maps an outbound protocol frame type to the fixed
// diagnostic event name from EYE/Debug.md §3. Unknown frame types (query
// frames, etc.) keep their raw type as the event name.
func commandEventName(frameType string) string {
	switch frameType {
	case protocol.FrameSendMessage:
		return "send.message"
	case protocol.FrameAbort, protocol.FrameOCAbort:
		return "send.abort"
	default:
		return frameType
	}
}

// connAgent returns the registered agent name of a connection, or "" before
// registration.
func connAgent(c *conn) string {
	if c == nil {
		return ""
	}
	return c.agent
}

// connEyeID returns the stable eye identity of a connection, or "".
func connEyeID(c *conn) string {
	if c == nil || c.register == nil {
		return ""
	}
	return summaryEyeID(c.register)
}

// connHostID returns the host the eye registered from, or "".
func connHostID(c *conn) string {
	if c == nil || c.register == nil {
		return ""
	}
	return string(c.register.HostID)
}

// payloadSessionID probes a sessionID out of a raw payload without decoding
// the full frame type. Empty when the frame carries no session identifier.
func payloadSessionID(raw json.RawMessage) string {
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

// commandType maps an outbound command frame to its stable semantic debug
// event type. Unmapped command frames carry an empty type.
func commandType(frameType string) string {
	switch frameType {
	case protocol.FrameSendMessage:
		return debuglog.TypeCmdSendMessage
	case protocol.FrameAbort, protocol.FrameOCAbort:
		return debuglog.TypeCmdAbort
	case protocol.FrameOCSessionGet:
		return debuglog.TypeCmdOCSessionGet
	default:
		return ""
	}
}

// commandDetail renders the semantic description of an outbound command by
// interpolating the sessionID and the mapped command name into a fixed
// template. Raw payloads are never dumped.
func commandDetail(frameType, sessionID string) string {
	name := commandEventName(frameType)
	if name == "" {
		return ""
	}
	if sessionID == "" {
		return fmt.Sprintf("发送 %s 命令到配对插件", name)
	}
	return fmt.Sprintf("向会话 %s 发送 %s 命令", sessionID, name)
}

// resultType maps a command result to its stable semantic debug event type.
func resultType(result string) string {
	switch result {
	case debuglog.ResultSuccess:
		return debuglog.TypeResultOk
	case debuglog.ResultFailure:
		return debuglog.TypeResultError
	case debuglog.ResultTimeout:
		return debuglog.TypeResultTimeout
	case debuglog.ResultNotFound:
		return debuglog.TypeResultNotFound
	default:
		return ""
	}
}

// captureInbound records an inbound frame observation at the very top of
// dispatch, before any selection gate or business handling, so unselected and
// unmonitored connections are observable when capture is enabled (Debug.md
// §4/§7). debug.info frames are recorded as kind "debug_info" with the
// payload's own event name; every other frame is a kind "frame" event named
// by its protocol type.
func (s *Server) captureInbound(c *conn, env protocol.Envelope) {
	if s.cfg.DebugLog == nil {
		return
	}
	e := debuglog.DebugEvent{
		TS:        time.Now().UnixMilli(),
		Direction: debuglog.DirIn,
		Agent:     connAgent(c),
		EyeID:     connEyeID(c),
		HostID:    connHostID(c),
		Event:     env.Type,
	}
	if env.Type == protocol.FrameDebugInfo {
		e.Kind = debuglog.KindDebugInfo
		e.Type = debuglog.TypeDebugInfo
		var p protocol.DebugInfoPayload
		if decode(env, &p) == nil {
			if p.Event != "" {
				e.Event = p.Event
			}
			e.SessionID = p.SessionID
			e.Detail = p.Detail
		}
	} else {
		e.Kind = debuglog.KindFrame
		e.Type = inboundType(env)
		e.SessionID = payloadSessionID(env.Payload)
		e.Detail = inboundDetail(env)
	}
	s.cfg.DebugLog.Append(e)
}

// inboundType maps a raw inbound frame type to its stable semantic debug
// event type. event.active is disambiguated by the payload's user/tool flags;
// unmapped frames carry an empty type.
func inboundType(env protocol.Envelope) string {
	if env.Type == protocol.FrameEventActive {
		var p protocol.ActivePayload
		if decode(env, &p) == nil {
			if p.Tool {
				return debuglog.TypeSessionActiveTool
			}
			if p.User {
				return debuglog.TypeSessionActiveUser
			}
		}
		return ""
	}
	switch env.Type {
	case protocol.FrameHeartbeat:
		return debuglog.TypeFrameHeartbeat
	case protocol.FrameRegister:
		return debuglog.TypeFrameRegister
	case protocol.FrameUnregister:
		return debuglog.TypeFrameUnregister
	case protocol.FrameEventStop:
		return debuglog.TypeSessionStop
	case protocol.FrameEventAbort:
		return debuglog.TypeSessionAbort
	case protocol.FrameEventIdle:
		return debuglog.TypeSessionIdle
	case protocol.FrameEventDeleted:
		return debuglog.TypeSessionDeleted
	case protocol.FrameEventCommand:
		return debuglog.TypeSessionCommand
	case protocol.FrameEventSessionInfo:
		return debuglog.TypeSessionInfo
	case protocol.FrameEventSystemNotice:
		return debuglog.TypeSessionNotice
	case protocol.FrameEventWaitingDecision:
		return debuglog.TypeSessionWaitingDecision
	case protocol.FrameToolBoss:
		return debuglog.TypeToolBoss
	case protocol.FrameToolBossStop:
		return debuglog.TypeToolBossStop
	default:
		return ""
	}
}

// inboundDetail renders a short, bounded, semantic description of an inbound
// frame, derived only from allow-listed payload fields interpolated into fixed
// templates (Debug.md §8). Raw payloads are never dumped. Everything is
// re-sanitized and truncated at the debuglog.Append boundary.
func inboundDetail(env protocol.Envelope) string {
	switch env.Type {
	case protocol.FrameHeartbeat:
		return "收到心跳，连接保持活跃"
	case protocol.FrameRegister:
		var p protocol.RegisterPayload
		if decode(env, &p) == nil {
			if p.Directory != "" {
				return fmt.Sprintf("插件 %s 注册成功（版本 %s，目录 %s）", p.Agent, p.Version, p.Directory)
			}
			return fmt.Sprintf("插件 %s 注册成功（版本 %s）", p.Agent, p.Version)
		}
	case protocol.FrameUnregister:
		var p protocol.UnregisterPayload
		if decode(env, &p) == nil && p.Reason != "" {
			return fmt.Sprintf("插件注销连接：%s", p.Reason)
		}
		return "插件注销连接"
	case protocol.FrameEventActive:
		var p protocol.ActivePayload
		if decode(env, &p) == nil {
			if p.Tool {
				return "会话活跃：正在调用工具"
			}
			if p.User {
				return "会话活跃：用户正在输入"
			}
			// Unclassified proactive report (assistant reply, session start…).
			// Shown in the console only — the session log hides these rows.
			return "插件主动汇报：会话活跃（未分类）"
		}
		return "插件主动汇报：会话活跃（未分类）"
	case protocol.FrameEventStop:
		return "收到停止信号，会话已停止"
	case protocol.FrameEventAbort:
		return "收到中止信号，会话已中止"
	case protocol.FrameEventIdle:
		return "会话进入空闲，等待用户输入"
	case protocol.FrameEventDeleted:
		return "会话已删除"
	case protocol.FrameEventCommand:
		var p protocol.CommandPayload
		if decode(env, &p) == nil {
			if p.Args != "" {
				return fmt.Sprintf("用户命令：%s %s", p.Command, p.Args)
			}
			return fmt.Sprintf("用户命令：%s", p.Command)
		}
	case protocol.FrameEventSessionInfo:
		var p protocol.SessionInfoPayload
		if decode(env, &p) == nil {
			if p.Title != "" {
				return fmt.Sprintf("会话信息：%s", p.Title)
			}
			return "会话信息已更新"
		}
	case protocol.FrameEventSystemNotice:
		var p protocol.SystemNoticePayload
		if decode(env, &p) == nil {
			if p.Notice != "" {
				return fmt.Sprintf("系统提示：%s", p.Notice)
			}
			return "收到系统提示"
		}
	case protocol.FrameEventWaitingDecision:
		var p protocol.WaitingDecisionPayload
		if decode(env, &p) == nil && p.Skippable {
			return "等待用户决策（可跳过）"
		}
		return "等待用户决策"
	case protocol.FrameToolBoss:
		var p protocol.BossToolPayload
		if decode(env, &p) == nil {
			return fmt.Sprintf("调用 boss 工具：静默阈值 %d 分钟", p.Minutes)
		}
	case protocol.FrameToolBossStop:
		return "调用 boss_stop 工具，停止当前会话"
	case protocol.FrameError:
		var p protocol.ErrorPayload
		if decode(env, &p) == nil {
			return fmt.Sprintf("%s：%s", p.Code, p.Message)
		}
	}
	return ""
}

// captureCommandOut records Center routing a command to a paired eye
// (Debug.md §6 item 3: "Center 是否发出了请求"). It fires once the routing
// decision has passed selection, next to the write, and never influences the
// decision itself.
func (s *Server) captureCommandOut(c *conn, sessionID, frameType string) {
	if s.cfg.DebugLog == nil {
		return
	}
	s.cfg.DebugLog.Append(debuglog.DebugEvent{
		TS:        time.Now().UnixMilli(),
		Direction: debuglog.DirOut,
		Kind:      debuglog.KindCommand,
		Type:      commandType(frameType),
		SessionID: sessionID,
		EyeID:     connEyeID(c),
		Agent:     connAgent(c),
		HostID:    connHostID(c),
		Event:     commandEventName(frameType),
		Detail:    commandDetail(frameType, sessionID),
	})
}

// captureResult records a Center-side result for a command — receipt,
// timeout, not-found, or failure — at the same points where activitylog
// records it. Purely observational.
func (s *Server) captureResult(c *conn, sessionID, frameType, result, detail string) {
	if s.cfg.DebugLog == nil {
		return
	}
	s.cfg.DebugLog.Append(debuglog.DebugEvent{
		TS:        time.Now().UnixMilli(),
		Direction: debuglog.DirCenter,
		Kind:      debuglog.KindResult,
		Type:      resultType(result),
		SessionID: sessionID,
		EyeID:     connEyeID(c),
		Agent:     connAgent(c),
		HostID:    connHostID(c),
		Event:     commandEventName(frameType),
		Result:    result,
		Detail:    detail,
	})
}

// captureVersionGate records a register frame refused by the identity/version
// policy (Debug.md §5). The agent name comes from the payload because the
// connection is never registered. Purely observational.
func (s *Server) captureVersionGate(c *conn, p protocol.RegisterPayload, event, detail string) {
	if s.cfg.DebugLog == nil {
		return
	}
	s.cfg.DebugLog.Append(debuglog.DebugEvent{
		TS:        time.Now().UnixMilli(),
		Direction: debuglog.DirIn,
		Kind:      debuglog.KindVersionGate,
		Type:      debuglog.TypeVersionGate,
		EyeID:     connEyeID(c),
		Agent:     p.Agent,
		Event:     event,
		Result:    debuglog.ResultFailure,
		Detail:    detail,
	})
}

// captureConnOpen records a new eye connection at accept time (Debug.md §6
// item 1). The connection is not yet registered, so agent identity is empty.
func (s *Server) captureConnOpen(c *conn) {
	if s.cfg.DebugLog == nil {
		return
	}
	s.cfg.DebugLog.Append(debuglog.DebugEvent{
		TS:        time.Now().UnixMilli(),
		Direction: debuglog.DirIn,
		Kind:      debuglog.KindFrame,
		Type:      debuglog.TypeConnOpen,
		Event:     "conn.open",
		Agent:     connAgent(c),
		Detail:    "插件连接已建立",
	})
}

// captureConnClosed records the teardown of an eye connection.
func (s *Server) captureConnClosed(c *conn) {
	if s.cfg.DebugLog == nil {
		return
	}
	s.cfg.DebugLog.Append(debuglog.DebugEvent{
		TS:        time.Now().UnixMilli(),
		Direction: debuglog.DirIn,
		Kind:      debuglog.KindFrame,
		Type:      debuglog.TypeConnClosed,
		Event:     "conn.closed",
		EyeID:     connEyeID(c),
		Agent:     connAgent(c),
		Detail:    "插件连接已关闭",
	})
}
