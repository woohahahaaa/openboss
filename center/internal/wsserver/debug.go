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
	"strings"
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

// sessionEventSet is the closed set of unified inbound event types whose
// debug-console reporting is owned by the canvas entry node (EyeEvent via
// nodelogic.reportEyeEvent). These frames reach the canvas through the
// OnActive/OnStop/... handlers, so wsserver no longer captures them here —
// capturing both sides would double-log every row. Connection-level frames
// (heartbeat/register/unregister/conn lifecycle/gate denials/debug info)
// never reach the canvas and stay captured in dispatch below.
var sessionEventSet = map[string]bool{
	protocol.EventUserTextInput:   true,
	protocol.EventUserCommand:     true,
	protocol.EventAgentTextOutput: true,
	protocol.EventAgentToolCall:   true,
	protocol.EventSessionStop:     true,
	protocol.EventSessionIdle:     true,
	protocol.EventSessionAbort:    true,
	protocol.EventSessionDeleted:  true,
	protocol.EventSystemNotice:    true,
	protocol.EventWaitingDecision: true,
	protocol.EventBossQuiet:       true,
	protocol.EventBossStop:        true,
	protocol.EventBossProgress:    true,
	protocol.EventAck:             true,
	protocol.EventError:           true,
}

// captureInbound records an inbound unified envelope observation at the very
// top of dispatch, before any selection gate or business handling, so
// unselected and unmonitored connections are observable when capture is
// enabled (Debug.md §4/§7). Session-level event types are skipped: their
// reporting authority moved to the canvas entry node (EyeEvent), which sees
// exactly the frames that pass pairing. The `debug` event is recorded as kind
// "debug_info" with the payload's own event name; every other captured event
// is a kind "frame" event typed by its unified event.type.
func (s *Server) captureInbound(c *conn, env protocol.EventEnvelope) {
	if s.cfg.DebugLog == nil {
		return
	}
	if sessionEventSet[env.Event.Type] {
		// Canvas-owned reporting (EyeEvent node); do not double-log here.
		return
	}
	e := debuglog.DebugEvent{
		TS:          env.Time,
		Direction:   debuglog.DirIn,
		Agent:       connAgent(c),
		EyeID:       connEyeID(c),
		HostID:      env.Host,
		SessionName: env.SessionName,
		// Record the session's known project/workspace so the console always
		// shows which project a frame belongs to (multi-workspace hosts).
		Project: s.projectFor(env.SessionID),
		// The unified envelope's own status surfaces as the row's result so
		// the console's 状态 column mirrors the upload format.
		Result: env.Event.Status,
		Event:  env.Event.Type,
	}
	if env.Event.Type == protocol.EventDebug {
		e.Kind = debuglog.KindDebugInfo
		e.Type = debuglog.TypeDebugInfo
		var p protocol.DebugInfoPayload
		if d, err := env.Event.DetailObject(); err == nil {
			_ = d.Parse(&p)
			if p.Event != "" {
				e.Event = p.Event
			}
			e.SessionID = p.SessionID
			e.Detail = p.Detail
		}
	} else {
		e.Kind = debuglog.KindFrame
		e.Type = inboundType(env)
		e.SessionID = env.SessionID
		e.Detail = inboundDetail(env)
	}
	s.cfg.DebugLog.Append(e)
}

// inboundType maps the unified event.type to its stable semantic debug event
// type. The DebugEvent.Type values here are the new EYE → Center type strings
// (debuglog mirrors them); unmapped events carry an empty type.
func inboundType(env protocol.EventEnvelope) string {
	switch env.Event.Type {
	case protocol.EventRegister:
		return debuglog.TypeFrameRegister
	case protocol.EventHeartbeat:
		return debuglog.TypeFrameHeartbeat
	case protocol.EventUnregister:
		return debuglog.TypeFrameUnregister
	case protocol.EventUserTextInput:
		return debuglog.TypeUserTextInput
	case protocol.EventUserCommand:
		return debuglog.TypeUserCommand
	case protocol.EventAgentTextOutput:
		return debuglog.TypeAgentTextOutput
	case protocol.EventAgentToolCall:
		return debuglog.TypeAgentToolCall
	case protocol.EventSessionStop:
		return debuglog.TypeSessionStop
	case protocol.EventSessionAbort:
		return debuglog.TypeSessionAbort
	case protocol.EventSessionIdle:
		return debuglog.TypeSessionIdle
	case protocol.EventSessionDeleted:
		return debuglog.TypeSessionDeleted
	case protocol.EventSystemNotice:
		return debuglog.TypeSessionNotice
	case protocol.EventWaitingDecision:
		return debuglog.TypeSessionWaitingDecision
	case protocol.EventBossQuiet:
		return debuglog.TypeToolBoss
	case protocol.EventBossStop:
		return debuglog.TypeToolBossStop
	case protocol.EventBossProgress:
		return debuglog.TypeToolBossProgress
	case protocol.EventAck:
		return debuglog.TypeAck
	case protocol.EventError:
		return debuglog.TypeError
	default:
		return ""
	}
}

// inboundDetail renders a short, bounded, semantic description of an inbound
// unified envelope, derived only from allow-listed detail fields interpolated
// into fixed templates (Debug.md §8). Raw payloads are never dumped.
// Everything is re-sanitized and truncated at the debuglog.Append boundary.
func inboundDetail(env protocol.EventEnvelope) string {
	d, err := env.Event.DetailObject()
	if err != nil {
		return ""
	}
	switch env.Event.Type {
	case protocol.EventHeartbeat:
		return "收到心跳，连接保持活跃"
	case protocol.EventRegister:
		var p protocol.RegisterDetail
		if d.Parse(&p) == nil {
			if p.Directory != "" {
				return fmt.Sprintf("插件 %s 注册成功（版本 %s，目录 %s）", env.AgentType, p.Version, p.Directory)
			}
			return fmt.Sprintf("插件 %s 注册成功（版本 %s）", env.AgentType, p.Version)
		}
	case protocol.EventUnregister:
		var p protocol.UnregisterDetail
		if d.Parse(&p) == nil && p.Reason != "" {
			return fmt.Sprintf("插件注销连接：%s", p.Reason)
		}
		return "插件注销连接"
	case protocol.EventUserTextInput:
		return "用户输入文字"
	case protocol.EventUserCommand:
		var p protocol.CommandDetail
		if d.Parse(&p) == nil {
			if len(p.Args) > 0 {
				return fmt.Sprintf("用户命令：%s %s", p.Command, strings.Join(p.Args, " "))
			}
			return fmt.Sprintf("用户命令：%s", p.Command)
		}
	case protocol.EventAgentTextOutput:
		return "Agent 输出文字"
	case protocol.EventAgentToolCall:
		var p protocol.ActiveToolDetail
		if d.Parse(&p) == nil {
			if p.ToolName != "" {
				return fmt.Sprintf("调用工具 %s", p.ToolName)
			}
			return "Agent 调用工具"
		}
	case protocol.EventSessionStop:
		return "收到停止信号，会话已停止"
	case protocol.EventSessionAbort:
		return "收到中止信号，会话已中止"
	case protocol.EventSessionIdle:
		return "会话进入空闲，等待用户输入"
	case protocol.EventSessionDeleted:
		return "会话已删除"
	case protocol.EventSystemNotice:
		var p protocol.SystemNoticeDetail
		if d.Parse(&p) == nil {
			if p.Notice != "" {
				return fmt.Sprintf("系统提示：%s", p.Notice)
			}
			return "收到系统提示"
		}
	case protocol.EventWaitingDecision:
		var p protocol.WaitingDecisionDetail
		if d.Parse(&p) == nil && p.Skippable {
			return "等待用户决策（可跳过）"
		}
		return "等待用户决策"
	case protocol.EventBossQuiet:
		var p protocol.BossQuietDetail
		if d.Parse(&p) == nil {
			return fmt.Sprintf("调用 boss 工具：静默阈值 %d 分钟", p.Minutes)
		}
	case protocol.EventBossStop:
		return "调用工具 boss_stop"
	case protocol.EventBossProgress:
		var p protocol.BossProgressDetail
		if d.Parse(&p) == nil {
			switch {
			case p.ProgressPercent == nil && p.RemainingSeconds == nil:
				return "调用工具 boss_progress：skip"
			case p.ProgressPercent == nil:
				return fmt.Sprintf("调用工具 boss_progress：剩余 %d 秒", *p.RemainingSeconds)
			case p.RemainingSeconds == nil:
				return fmt.Sprintf("调用工具 boss_progress：%d%%", *p.ProgressPercent)
			default:
				return fmt.Sprintf("调用工具 boss_progress：%d%% 剩余 %d 秒", *p.ProgressPercent, *p.RemainingSeconds)
			}
		}
	case protocol.EventAck:
		var p protocol.AckDetail
		if d.Parse(&p) == nil {
			return fmt.Sprintf("回执确认：taskType=%s requestID=%s", p.TaskType, p.RequestID)
		}
		return "收到回执确认"
	case protocol.EventError:
		var p protocol.ErrorDetail
		if d.Parse(&p) == nil {
			if p.Message != "" {
				return fmt.Sprintf("%s：%s", p.Reason, p.Message)
			}
			return p.Reason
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
		Project:   s.projectFor(sessionID),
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
		Project:   s.projectFor(sessionID),
		Event:     commandEventName(frameType),
		Result:    result,
		Detail:    detail,
	})
}

// projectFor returns the project/workspace key recorded for a session,
// preferring the agent-reported project (via projectResolver from the sheet)
// and falling back to the session directory when no resolver is set.
func (s *Server) projectFor(sessionID string) string {
	if sessionID == "" {
		return ""
	}
	if s.projectResolver != nil {
		if p := s.projectResolver(sessionID); p != "" {
			return p
		}
	}
	s.pairedEyeMu.Lock()
	defer s.pairedEyeMu.Unlock()
	return s.sessionDir[sessionID]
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
