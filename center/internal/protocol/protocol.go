// Package protocol defines the WebSocket frame types shared between Center
// and Eye. The protocol is documented in shared/protocol.md.
package protocol

import (
	"encoding/json"
	"fmt"
	"time"
)

// GroupingMode controls which identity scope Center uses for an eye.
type GroupingMode string

const (
	GroupingModeByProcess GroupingMode = "by_process"
	GroupingModeByHost    GroupingMode = "by_host"
)

// GroupingModeForAgent returns Center's grouping policy for an agent. It is
// the default used when an eye registers without declaring its own mode.
// Every modern EYE bundle declares by_host (single host-aggregated process),
// so opencode follows the same policy as the other agents.
func GroupingModeForAgent(agent string) GroupingMode {
	switch agent {
	case "chatgpt", "workbuddy", "openclaw", "opencode":
		return GroupingModeByHost
	default:
		return GroupingModeByProcess
	}
}

type HostID string
type EyeID string

// EyeIdentity contains the stable identity inputs for one eye process.
type EyeIdentity struct {
	HostID         HostID
	EyePID         int
	EyeStartedAtMs int64
}

// HookSource identifies the eye that produced a lifecycle HTTP hook. Hook
// processes are independent from eye WebSocket processes, so Center treats
// this as a claim until it exactly matches a registered eye.
type HookSource struct {
	HostID          HostID `json:"hostID,omitempty"`
	EyeID           EyeID  `json:"eyeID,omitempty"`
	SourceEyeID     EyeID  `json:"sourceEyeID,omitempty"`
	EyePID          int    `json:"eyePID,omitempty"`
	EyeStartedAtMs  int64  `json:"eyeStartedAtMs,omitempty"`
	AgentProcessPID *int   `json:"agentProcessPID,omitempty"`
}

// RegisteredEyeID returns the explicitly named source eye, accepting
// sourceEyeID as the backwards-compatible alias.
func (s HookSource) RegisteredEyeID() EyeID {
	if s.EyeID != "" {
		return s.EyeID
	}
	return s.SourceEyeID
}

// IsComplete reports whether a hook source has all fields needed to verify its
// claimed eye identity against a WebSocket registration.
func (s HookSource) IsComplete() bool {
	return s.HostID != "" && s.RegisteredEyeID() != "" && s.EyePID > 0 && s.EyeStartedAtMs > 0
}

// HasClaim distinguishes a legacy hook from an incomplete or unverified source
// assertion, which must not fall back to arbitrary eye metadata.
func (s HookSource) HasClaim() bool {
	return s.HostID != "" || s.EyeID != "" || s.SourceEyeID != "" || s.EyePID > 0 || s.EyeStartedAtMs > 0 || s.AgentProcessPID != nil
}

// DeriveEyeID deterministically identifies an eye process on a host.
func DeriveEyeID(identity EyeIdentity) EyeID {
	return EyeID(fmt.Sprintf("%s_%d_%d", identity.HostID, identity.EyePID, identity.EyeStartedAtMs))
}

// Direction constants are used as the "type" field of every frame envelope.
const (
	// Eye → Center
	FrameRegister             = "register"
	FrameHeartbeat            = "heartbeat"
	FrameUnregister           = "unregister"
	FrameEventActive          = "event.active"
	FrameEventStop            = "event.stop"
	FrameEventAbort           = "event.abort"
	FrameEventIdle            = "event.idle"
	FrameEventDeleted         = "event.deleted"
	FrameEventCommand         = "event.command"
	FrameEventSessionInfo     = "event.session_info"
	FrameEventSystemNotice    = "event.system_notice"
	FrameEventWaitingDecision = "event.waiting_decision"
	FrameToolBoss             = "tool.boss"
	FrameToolBossStop         = "tool.boss_stop"
	FrameToolBossProgress     = "tool.boss_progress"
	FrameOCSession            = "oc.session"
	FrameOCStatus             = "oc.status"
	FrameOCAborted            = "oc.aborted"
	FrameSendMessageAck       = "send.message.ack"
	FrameAbortAck             = "abort.ack"
	FrameBossStopAck          = "tool.boss_stop.ack"
	FrameAgentMdSetAck        = "agent.md.set.ack"
	FrameAgentMdCheckAck      = "agent.md.check.ack"
	FrameError                = "error"
	// FrameDebugInfo is the EYE → Center diagnostic frame (EYE/Debug.md §4):
	// additive, opt-in, and carrying no business state.
	FrameDebugInfo = "debug.info"

	// Center → Eye
	FrameWelcome      = "welcome"
	FrameSendMessage  = "send.message"
	FrameAbort        = "abort"
	FrameAgentMdSet   = "agent.md.set"
	FrameAgentMdCheck = "agent.md.check"
	FrameOCSessionGet = "oc.session.get"
	FrameOCStatusGet  = "oc.status.get"
	FrameOCSessionLst = "oc.session.list"
	FrameOCAbort      = "oc.abort"
)

// Envelope is the outer JSON object for every frame.
type Envelope struct {
	Type    string          `json:"type"`
	ID      string          `json:"id,omitempty"`
	TS      int64           `json:"ts"`
	Payload json.RawMessage `json:"payload"`
}

// RegisterPayload is sent by Eye on connect.
type RegisterPayload struct {
	// Token is the shared OpenBoss auth token read from
	// ~/.openboss/center-token. New-style plugins carry it so Center can
	// reject old plugins (which never learned the token) at the door.
	Token string `json:"token,omitempty"`
	// Name is the plugin identity the register frame claims. Center's sealed
	// compatibility policy (pluginpolicy) requires it to exactly equal the
	// policy name, and its Version to be >= the policy's minCompatible.
	Name            string       `json:"name"`
	EyeInstanceID   string       `json:"eyeInstanceID"`
	HostID          HostID       `json:"hostID"`
	GroupingMode    GroupingMode `json:"groupingMode"`
	EyePID          int          `json:"eyePID"`
	EyeStartedAtMs  int64        `json:"eyeStartedAtMs"`
	EyeID           EyeID        `json:"eyeID"`
	Agent           string       `json:"agent,omitempty"`
	Version         string       `json:"version"`
	Project         string       `json:"project,omitempty"`
	Directory       string       `json:"directory,omitempty"`
	Worktree        string       `json:"worktree,omitempty"`
	ServerURL       string       `json:"serverUrl,omitempty"`
	OpenCodeVersion string       `json:"opencodeVersion,omitempty"`
	Abilities       []string     `json:"abilities,omitempty"`
	Nonce           string       `json:"nonce,omitempty"`
	EyeProcessId    int          `json:"eyeProcessId,omitempty"`
	ParentProcessId int          `json:"parentProcessId,omitempty"`
	StartedAtUnixMs int64        `json:"startedAtUnixMs,omitempty"`
	AgentProcessPID *int         `json:"agentProcessPID,omitempty"`
}

// WelcomePayload is sent by Center in response to register. Reserved
// for future handshake fields; the legacy Token field was removed when
// the shared-token auth gate was dropped (the token was only readable
// by same-host processes anyway, so the gate was decorative).
type WelcomePayload struct {
}

// HeartbeatPayload is empty.
type HeartbeatPayload struct{}

// UnregisterPayload carries an optional reason.
type UnregisterPayload struct {
	Reason string `json:"reason,omitempty"`
}

// ActivePayload reports a non-stop message observed by Eye.
type ActivePayload struct {
	SessionID   string   `json:"sessionID"`
	ParentID    string   `json:"parentID,omitempty"`
	Ancestors   []string `json:"ancestors,omitempty"`
	SessionName string   `json:"sessionName,omitempty"`
	Directory   string   `json:"directory,omitempty"`
	// User is true when the activity is a genuine new user message, which is
	// allowed to revive a stopped session; agent wrap-up activity is not.
	User bool `json:"user,omitempty"`
	// Tool is true when the AI message contained a tool call. It resets the
	// reminder count and, unless the tool is an OpenBoss-provided one, revives
	// a stopped session: a real tool call proves the agent resumed work.
	Tool bool `json:"tool,omitempty"`
	// ToolName is the invoked tool's name, when the eye can report it. Used to
	// exempt the OpenBoss tools (boss, boss_stop, boss_progress) from reviving
	// a stopped session — those report on the monitoring itself and must not
	// count as resumed work.
	ToolName string `json:"toolName,omitempty"`
	// Model is the session's current model (providerID/modelID) reported by
	// the eye alongside activity, so Center refreshes it from events instead
	// of polling the eye for it.
	Model string `json:"model,omitempty"`
}

// StopPayload is reported when the agent calls boss_stop.
type StopPayload struct {
	SessionID string `json:"sessionID"`
	Directory string `json:"directory,omitempty"`
}

// AbortEventPayload is reported when a session run is forcibly interrupted
// (user abort, agent error). Eye only reports the fact; Center decides
// whether/how to change the session state.
type AbortEventPayload struct {
	SessionID string `json:"sessionID"`
	Directory string `json:"directory,omitempty"`
}

// IdleEventPayload is reported when an agent run finishes and waits for input.
// Eye only reports the fact; Center decides the monitoring consequences.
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
// forwarded so Center is not forced into a slow per-session lookup.
type SessionInfoPayload struct {
	SessionID string `json:"sessionID"`
	Title     string `json:"title"`
	Directory string `json:"directory,omitempty"`
}

// BossToolPayload is sent when boss custom tool is invoked.
type BossToolPayload struct {
	SessionID string `json:"sessionID"`
	Minutes   int    `json:"minutes"`
}

// BossStopToolPayload is sent when boss_stop custom tool is invoked.
type BossStopToolPayload struct {
	SessionID string `json:"sessionID"`
	Directory string `json:"directory,omitempty"`
	Worktree  string `json:"worktree,omitempty"`
}

// BossProgressToolPayload is sent when the boss_progress custom tool is
// invoked: the agent's own estimate of completion (0..100) and/or of
// remaining time (seconds). Either field may be omitted: a missing
// progressPercent means "no percent known" (Center renders countdown-only,
// no bar), a missing remainingSeconds means "no time estimate" (Center
// renders the bar without the projected middle band and without a
// countdown). Both fields omitted signals a "skip" report — Center stores
// nothing to display but still restarts the periodic progress-reminder
// anchor clock. Fire-and-forget; the latest values win.
type BossProgressToolPayload struct {
	SessionID        string `json:"sessionID"`
	ProgressPercent  *int   `json:"progressPercent,omitempty"`
	RemainingSeconds *int64 `json:"remainingSeconds,omitempty"`
	Directory        string `json:"directory,omitempty"`
	Worktree         string `json:"worktree,omitempty"`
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

// OCRequestGetSession is Center → Eye.
type OCRequestGetSession struct {
	RequestID string `json:"requestID"`
	SessionID string `json:"sessionID"`
}

// OCRequestStatusGet is Center → Eye.
type OCRequestStatusGet struct {
	RequestID string `json:"requestID"`
}

// OCRequestSessionList is Center → Eye.
type OCRequestSessionList struct {
	RequestID string `json:"requestID"`
}

// OCRequestAbort is Center → Eye.
type OCRequestAbort struct {
	SessionID string `json:"sessionID"`
	RequestID string `json:"requestID"`
}

// RemindPayload is Center → Eye (legacy; superseded by SendMessagePayload).
type RemindPayload struct {
	SessionID string `json:"sessionID"`
	Text      string `json:"text"`
	RequestID string `json:"requestID"`
	// SuppressUntil is the unix-seconds cooldown deadline for this session:
	// the eye must not execute another reminder for the session before this
	// instant. The eye keeps the latest deadline seen per session and drops
	// duplicate remind frames inside the window.
	SuppressUntil int64 `json:"suppressUntil,omitempty"`
}

// SendMessagePayload is Center → Eye: inject one typed message into a
// session. The eye only passes content through; it never records or generates
// it. TaskID is unique per action and echoed back in the ack so Center knows
// which task (and of which type) was executed. Extend carries type-specific
// extra fields (e.g. suppressUntil for legacy reminder cooldown).
type SendMessagePayload struct {
	SessionID string         `json:"sessionID"`
	TaskID    string         `json:"taskID"`
	Type      string         `json:"type"`
	Content   string         `json:"content"`
	Extend    map[string]any `json:"extend,omitempty"`
}

// SendMessageAckPayload confirms that Eye accepted and executed the message.
// TaskID plus Type attribute the receipt to the originating task.
type SendMessageAckPayload struct {
	SessionID     string `json:"sessionID"`
	TaskID        string `json:"taskID"`
	Type          string `json:"type"`
	EyeInstanceID string `json:"eyeInstanceID"`
}

// SystemNoticePayload is Eye → Center (event.system_notice): a system-level
// notice surfaced in the session (e.g. an error). Notice is a bounded
// free-text summary.
type SystemNoticePayload struct {
	SessionID string `json:"sessionID"`
	Notice    string `json:"notice,omitempty"`
	Directory string `json:"directory,omitempty"`
}

// AgentMdSetPayload is Center → Eye (agent.md.set): inject/replace the
// [openboss]:start..end fingerprint block in the agent's AGENTS.md. Content is
// the bare prompt body; the eye wraps it with the fingerprint markers.
type AgentMdSetPayload struct {
	// Content is the prompt body to place between the fingerprints.
	Content string `json:"content"`
	// TaskID correlates the ack with this specific dispatch.
	TaskID string `json:"taskID,omitempty"`
}

// AgentMdSetAckPayload confirms that Eye wrote (or refused) the fingerprint
// block. Written=false means the target file could not be located/written.
type AgentMdSetAckPayload struct {
	EyeInstanceID string `json:"eyeInstanceID"`
	Path          string `json:"path"`
	Written       bool   `json:"written"`
	Replaced      bool   `json:"replaced"`
	TaskID        string `json:"taskID,omitempty"`
}

// AgentMdCheckAckPayload reports the state of the agent's AGENTS.md fingerprint
// block back to Center (agent.md.check.ack). The eye reports facts only:
// Missing=true when the file or the start fingerprint is absent, Hash is the
// truncated SHA-256 of the block body on disk. Center decides whether the
// block drifted from the configured text; the eye never judges mismatch.
// Content carries the full AGENTS.md file text when the eye could read it,
// used to render a read-only preview with the fingerprint block highlighted.
type AgentMdCheckAckPayload struct {
	EyeInstanceID string `json:"eyeInstanceID"`
	Path          string `json:"path"`
	Missing       bool   `json:"missing"`
	Hash          string `json:"hash,omitempty"`
	Content       string `json:"content,omitempty"`
}

// WaitingDecisionType is the kind of user decision a session is waiting on.
type WaitingDecisionType string

const (
	WaitingDecisionAuthorization WaitingDecisionType = "authorization"
	WaitingDecisionQuestion      WaitingDecisionType = "question"
)

// WaitingDecisionPayload is Eye → Center (event.waiting_decision): the
// session is waiting on a user decision. Skippable is decided by the host
// (whether the flow can continue without the user acting), not by the user.
type WaitingDecisionPayload struct {
	SessionID string              `json:"sessionID"`
	Type      WaitingDecisionType `json:"type"`
	Skippable bool                `json:"skippable"`
	Directory string              `json:"directory,omitempty"`
}

// AbortAckPayload confirms that Eye executed the abort. Same attribution
// fields as SendMessageAckPayload so a duplicate receipt can be traced to a
// concrete eye instance.
type AbortAckPayload struct {
	SessionID     string `json:"sessionID"`
	RequestID     string `json:"requestID"`
	EyeInstanceID string `json:"eyeInstanceID"`
}

// BossStopAckPayload confirms that Center applied the stop.
type BossStopAckPayload struct {
	SessionID string `json:"sessionID"`
	RequestID string `json:"requestID"`
}

// AbortPayload is Center → Eye.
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

// DebugInfoPayload is the payload of the EYE → Center "debug.info" frame
// (EYE/Debug.md §4), mirroring the DebugInfoPayload interface in
// EYE/_source/protocol.ts. Debug data is bounded and sanitized per Debug.md
// §8: only allow-listed fields, truncated identifiers, bounded detail. Never
// tokens, credentials, raw prompts/responses, or arbitrary object dumps.
type DebugInfoPayload struct {
	// Source identifies the producer: "plugin" | "translator" | "manager" |
	// "sub-function:<cap>" | "tool:<name>".
	Source string `json:"source"`
	// Event is the machine-readable event name, e.g. "cmd.received" |
	// "capability.ok" | "capability.error" | "capability.unsupported" |
	// "route.unsupported" | "transport.status".
	Event string `json:"event"`
	// Kind is the capability/event identifier per Debug.md §3, e.g.
	// "send.prompt".
	Kind string `json:"kind"`
	// SessionID is a truncated session identifier (omitted when unknown).
	SessionID string `json:"sessionID,omitempty"`
	// RequestID is a truncated request identifier (omitted when unknown).
	RequestID string `json:"requestID,omitempty"`
	// Detail is a bounded, sanitized free-text summary.
	Detail string `json:"detail,omitempty"`
	// DurationMs is the wall-clock millis a routed operation took, when
	// measured.
	DurationMs int64 `json:"durationMs,omitempty"`
}

// Now returns the unix-seconds timestamp used in frame envelopes.
func Now() int64 {
	return time.Now().Unix()
}
