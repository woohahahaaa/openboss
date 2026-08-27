// Debug capture helpers for the WOGO Central debug window (EYE/Debug.md).
//
// Everything here is strictly observational. The capture hooks run at points
// where Central already makes its routing/decision choices and only record
// what happened; they never alter selection, serving-bridge ownership,
// debounce, takeover, routing, or any other business state. When the debug
// log is nil or capture is disabled, every helper is a no-op, and the log's
// Append never blocks the dispatch path.
package wsserver

import (
	"encoding/json"
	"fmt"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/debuglog"
	"github.com/woohahahaaa/wogo/central/internal/protocol"
)

// commandEventName maps an outbound protocol frame type to the fixed
// diagnostic event name from EYE/Debug.md §3. Unknown frame types (query
// frames, etc.) keep their raw type as the event name.
func commandEventName(frameType string) string {
	switch frameType {
	case protocol.FrameRemind:
		return "send.reminder"
	case protocol.FrameAbort, protocol.FrameOCAbort:
		return "send.abort"
	case protocol.FrameOCPrompt:
		return "send.prompt"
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

// connBridgeID returns the stable bridge identity of a connection, or "".
func connBridgeID(c *conn) string {
	if c == nil || c.register == nil {
		return ""
	}
	return summaryBridgeID(c.register)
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

// captureInbound records an inbound frame observation at the very top of
// dispatch, before any selection gate or business handling, so unselected and
// unmonitored connections are observable when capture is enabled (Debug.md
// §4/§7). debug.info frames are recorded as kind "debug_info" with the
// payload's own event name; every other frame is a kind "frame" event named
// by its protocol type.
func (s *Server) captureInbound(c *conn, env protocol.Envelope) {
	if s.cfg.DebugLog == nil || !s.cfg.DebugLog.Enabled() {
		return
	}
	e := debuglog.DebugEvent{
		TS:        time.Now().UnixMilli(),
		Direction: debuglog.DirIn,
		Agent:     connAgent(c),
		BridgeID:  connBridgeID(c),
		Event:     env.Type,
	}
	if env.Type == protocol.FrameDebugInfo {
		e.Kind = debuglog.KindDebugInfo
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
		e.SessionID = payloadSessionID(env.Payload)
		e.Detail = frameDetail(env)
	}
	s.cfg.DebugLog.Append(e)
}

// frameDetail returns a short, bounded detail line for an inbound frame,
// derived only from allow-listed payload fields. Everything is re-sanitized
// and truncated at the debuglog.Append boundary, so a raw secret can never be
// retained even if a payload field is misused here.
func frameDetail(env protocol.Envelope) string {
	switch env.Type {
	case protocol.FrameRegister:
		var p protocol.RegisterPayload
		if decode(env, &p) == nil {
			if p.Directory != "" {
				return fmt.Sprintf("%s %s", p.Directory, p.Version)
			}
			return p.Version
		}
	case protocol.FrameEventActive:
		var p protocol.ActivePayload
		if decode(env, &p) == nil {
			return fmt.Sprintf("user=%t tool=%t", p.User, p.Tool)
		}
	case protocol.FrameEventCommand:
		var p protocol.CommandPayload
		if decode(env, &p) == nil {
			if p.Args != "" {
				return fmt.Sprintf("%s %s", p.Command, p.Args)
			}
			return p.Command
		}
	case protocol.FrameEventSessionInfo:
		var p protocol.SessionInfoPayload
		if decode(env, &p) == nil {
			return p.Title
		}
	case protocol.FrameError:
		var p protocol.ErrorPayload
		if decode(env, &p) == nil {
			return fmt.Sprintf("%s: %s", p.Code, p.Message)
		}
	case protocol.FrameRemindAck, protocol.FrameAbortAck:
		var probe struct {
			BridgeInstanceID string `json:"bridgeInstanceID"`
		}
		if json.Unmarshal(env.Payload, &probe) == nil {
			return probe.BridgeInstanceID
		}
	}
	return ""
}

// captureCommandOut records Central routing a command to a serving bridge
// (Debug.md §6 item 3: "Central 是否发出了请求"). It fires once the routing
// decision has passed selection, next to the write, and never influences the
// decision itself.
func (s *Server) captureCommandOut(c *conn, sessionID, frameType string) {
	if s.cfg.DebugLog == nil || !s.cfg.DebugLog.Enabled() {
		return
	}
	s.cfg.DebugLog.Append(debuglog.DebugEvent{
		TS:        time.Now().UnixMilli(),
		Direction: debuglog.DirOut,
		Kind:      debuglog.KindCommand,
		SessionID: sessionID,
		BridgeID:  connBridgeID(c),
		Agent:     connAgent(c),
		Event:     commandEventName(frameType),
	})
}

// captureResult records a Central-side result for a command — receipt,
// timeout, not-found, or failure — at the same points where activitylog
// records it. Purely observational.
func (s *Server) captureResult(c *conn, sessionID, frameType, result, detail string) {
	if s.cfg.DebugLog == nil || !s.cfg.DebugLog.Enabled() {
		return
	}
	s.cfg.DebugLog.Append(debuglog.DebugEvent{
		TS:        time.Now().UnixMilli(),
		Direction: debuglog.DirCentral,
		Kind:      debuglog.KindResult,
		SessionID: sessionID,
		BridgeID:  connBridgeID(c),
		Agent:     connAgent(c),
		Event:     commandEventName(frameType),
		Result:    result,
		Detail:    detail,
	})
}

// captureVersionGate records a register frame refused by the identity/version
// policy (Debug.md §5). The agent name comes from the payload because the
// connection is never registered. Purely observational.
func (s *Server) captureVersionGate(c *conn, p protocol.RegisterPayload, event, detail string) {
	if s.cfg.DebugLog == nil || !s.cfg.DebugLog.Enabled() {
		return
	}
	s.cfg.DebugLog.Append(debuglog.DebugEvent{
		TS:        time.Now().UnixMilli(),
		Direction: debuglog.DirIn,
		Kind:      debuglog.KindVersionGate,
		BridgeID:  connBridgeID(c),
		Agent:     p.Agent,
		Event:     event,
		Result:    debuglog.ResultFailure,
		Detail:    detail,
	})
}
