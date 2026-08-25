// Package protocol defines the WebSocket frame types shared between Central
// and Bridge. The protocol is documented in shared/protocol.md.
package protocol

import (
	"encoding/json"
	"time"
)

// Direction constants are used as the "type" field of every frame envelope.
const (
	// Bridge → Central
	FrameRegister         = "register"
	FrameHeartbeat        = "heartbeat"
	FrameUnregister       = "unregister"
	FrameEventActive      = "event.active"
	FrameEventPause       = "event.pause"
	FrameEventAbort       = "event.abort"
	FrameEventIdle        = "event.idle"
	FrameEventDeleted     = "event.deleted"
	FrameEventCommand     = "event.command"
	FrameEventSessionInfo = "event.session_info"
	FrameToolWogo         = "tool.wogo"
	FrameToolWogoP        = "tool.wogo_pause"
	FrameOCSession        = "oc.session"
	FrameOCStatus         = "oc.status"
	FrameOCAborted        = "oc.aborted"
	FrameOCPrompted       = "oc.prompted"
	FrameRemindAck        = "remind.ack"
	FrameAbortAck         = "abort.ack"
	FrameWogoPauseAck     = "tool.wogo_pause.ack"
	FrameError            = "error"

	// Central → Bridge
	FrameWelcome      = "welcome"
	FrameRemind       = "remind"
	FrameAbort        = "abort"
	FrameOCSessionGet = "oc.session.get"
	FrameOCStatusGet  = "oc.status.get"
	FrameOCSessionLst = "oc.session.list"
	FrameOCAbort      = "oc.abort"
	FrameOCPrompt     = "oc.prompt_async"
)

// Envelope is the outer JSON object for every frame.
type Envelope struct {
	Type    string          `json:"type"`
	ID      string          `json:"id,omitempty"`
	TS      int64           `json:"ts"`
	Payload json.RawMessage `json:"payload"`
}

// RegisterPayload is sent by Bridge on connect.
type RegisterPayload struct {
	BridgeInstanceID string   `json:"bridgeInstanceID"`
	Agent            string   `json:"agent,omitempty"`
	Version          string   `json:"version"`
	Project          string   `json:"project,omitempty"`
	Directory        string   `json:"directory,omitempty"`
	Worktree         string   `json:"worktree,omitempty"`
	ServerURL        string   `json:"serverUrl,omitempty"`
	OpenCodeVersion  string   `json:"opencodeVersion,omitempty"`
	Abilities        []string `json:"abilities,omitempty"`
	Nonce            string   `json:"nonce,omitempty"`
	BridgeProcessId  int      `json:"bridgeProcessId,omitempty"`
	ParentProcessId  int      `json:"parentProcessId,omitempty"`
	StartedAtUnixMs  int64    `json:"startedAtUnixMs,omitempty"`
}

// WelcomePayload is sent by Central in response to register.
type WelcomePayload struct {
	Token string `json:"token"`
}

// HeartbeatPayload is empty.
type HeartbeatPayload struct{}

// UnregisterPayload carries an optional reason.
type UnregisterPayload struct {
	Reason string `json:"reason,omitempty"`
}

// ActivePayload reports a non-pause message observed by Bridge.
type ActivePayload struct {
	SessionID   string   `json:"sessionID"`
	ParentID    string   `json:"parentID,omitempty"`
	Ancestors   []string `json:"ancestors,omitempty"`
	SessionName string   `json:"sessionName,omitempty"`
	Directory   string   `json:"directory,omitempty"`
	// User is true when the activity is a genuine new user message, which is
	// allowed to revive a paused session; agent wrap-up activity is not.
	User bool `json:"user,omitempty"`
	// Tool is true when the AI message contained a tool call. It is the
	// standalone trigger for resetting the reminder count (but not for
	// reviving a paused session, which only user messages do).
	Tool bool `json:"tool,omitempty"`
}

// PausePayload is reported when the agent calls wogo_pause.
type PausePayload struct {
	SessionID string `json:"sessionID"`
	Directory string `json:"directory,omitempty"`
}

// AbortEventPayload is reported when a session run is forcibly interrupted
// (user abort, agent error). Bridge only reports the fact; Central decides
// whether/how to change the session state.
type AbortEventPayload struct {
	SessionID string `json:"sessionID"`
	Directory string `json:"directory,omitempty"`
}

// IdleEventPayload is reported when an agent run finishes and waits for input.
// Bridge only reports the fact; Central decides the monitoring consequences.
type IdleEventPayload struct {
	SessionID string `json:"sessionID"`
	Directory string `json:"directory,omitempty"`
}

// DeletedEventPayload is reported when the agent software deletes a session.
type DeletedEventPayload struct {
	SessionID string `json:"sessionID"`
	Directory string `json:"directory,omitempty"`
}

// CommandPayload carries user-typed slash-command invocations.
type CommandPayload struct {
	SessionID string `json:"sessionID"`
	Command   string `json:"command"`
	Args      string `json:"args,omitempty"`
	Directory string `json:"directory,omitempty"`
}

// SessionInfoPayload is event.session_info: the agent-reported session title,
// forwarded so Central is not forced into a slow per-session lookup.
type SessionInfoPayload struct {
	SessionID string `json:"sessionID"`
	Title     string `json:"title"`
	Directory string `json:"directory,omitempty"`
}

// WogoToolPayload is sent when wogo custom tool is invoked.
type WogoToolPayload struct {
	SessionID string `json:"sessionID"`
	Minutes   int    `json:"minutes"`
}

// WogoPauseToolPayload is sent when wogo_pause custom tool is invoked.
type WogoPauseToolPayload struct {
	SessionID string `json:"sessionID"`
	Directory string `json:"directory,omitempty"`
	Worktree  string `json:"worktree,omitempty"`
}

// OCSession mirrors the relevant subset of an OpenCode session.
type OCSession struct {
	ID        string                 `json:"id"`
	Title     string                 `json:"title,omitempty"`
	ParentID  string                 `json:"parentID,omitempty"`
	Archived  *int64                 `json:"archived,omitempty"`
	Time      map[string]interface{} `json:"time,omitempty"`
	RawStatus string                 `json:"rawStatus,omitempty"`
	Model     string                 `json:"model,omitempty"`
}

// OCSessionPayload is the response to oc.session.get / oc.session.list.
type OCSessionPayload struct {
	RequestID string      `json:"requestID"`
	Session   *OCSession  `json:"session,omitempty"`
	Sessions  []OCSession `json:"sessions,omitempty"`
}

// OCStatus mirrors GET /session/status.
type OCStatus struct {
	Busy map[string]interface{} `json:"busy,omitempty"`
}

// OCStatusPayload is the response to oc.status.get.
type OCStatusPayload struct {
	RequestID string    `json:"requestID"`
	Status    *OCStatus `json:"status,omitempty"`
}

// OCAbortedPayload confirms that an abort was executed.
type OCAbortedPayload struct {
	SessionID string `json:"sessionID"`
	RequestID string `json:"requestID"`
}

// OCPromptedPayload confirms a prompt_async submission.
type OCPromptedPayload struct {
	SessionID string `json:"sessionID"`
	RequestID string `json:"requestID"`
}

// OCRequestGetSession is Central → Bridge.
type OCRequestGetSession struct {
	RequestID string `json:"requestID"`
	SessionID string `json:"sessionID"`
}

// OCRequestStatusGet is Central → Bridge.
type OCRequestStatusGet struct {
	RequestID string `json:"requestID"`
}

// OCRequestSessionList is Central → Bridge.
type OCRequestSessionList struct {
	RequestID string `json:"requestID"`
}

// OCRequestAbort is Central → Bridge.
type OCRequestAbort struct {
	SessionID string `json:"sessionID"`
	RequestID string `json:"requestID"`
}

// Part is a single part of a prompt message.
type Part struct {
	Type string `json:"type"`
	Text string `json:"text,omitempty"`
}

// OCRequestPromptAsync is Central → Bridge.
type OCRequestPromptAsync struct {
	SessionID string `json:"sessionID"`
	Parts     []Part `json:"parts"`
	NoReply   bool   `json:"noReply,omitempty"`
	RequestID string `json:"requestID"`
}

// RemindPayload is Central → Bridge.
type RemindPayload struct {
	SessionID string `json:"sessionID"`
	Text      string `json:"text"`
	RequestID string `json:"requestID"`
	// SuppressUntil is the unix-seconds cooldown deadline for this session:
	// the bridge must not execute another reminder for the session before this
	// instant. The bridge keeps the latest deadline seen per session and drops
	// duplicate remind frames inside the window.
	SuppressUntil int64 `json:"suppressUntil,omitempty"`
}

// RemindAckPayload confirms that Bridge accepted and executed the reminder
// prompt. BridgeInstanceID identifies which bridge instance actually ran
// the action so Central can attribute the receipt when several workspaces
// share a session store.
type RemindAckPayload struct {
	SessionID        string `json:"sessionID"`
	RequestID        string `json:"requestID"`
	BridgeInstanceID string `json:"bridgeInstanceID"`
}

// AbortAckPayload confirms that Bridge executed the abort. Same attribution
// fields as RemindAckPayload so a duplicate receipt can be traced to a
// concrete bridge instance.
type AbortAckPayload struct {
	SessionID        string `json:"sessionID"`
	RequestID        string `json:"requestID"`
	BridgeInstanceID string `json:"bridgeInstanceID"`
}

// WogoPauseAckPayload confirms that Central applied the pause.
type WogoPauseAckPayload struct {
	SessionID string `json:"sessionID"`
	RequestID string `json:"requestID"`
}

// AbortPayload is Central → Bridge.
type AbortPayload struct {
	SessionID string `json:"sessionID"`
	// RequestID correlates the AbortAck that comes back with this specific
	// dispatch. Empty when the sender doesn't expect a receipt.
	RequestID string `json:"requestID,omitempty"`
}

// ErrorPayload is bidirectional.
type ErrorPayload struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Context string `json:"context,omitempty"`
}

// Now returns the unix-seconds timestamp used in frame envelopes.
func Now() int64 {
	return time.Now().Unix()
}
