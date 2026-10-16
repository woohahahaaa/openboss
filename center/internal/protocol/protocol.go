// Package protocol defines the wire types shared between Center and Eye.
// The protocol is documented in
// EYE/_Design Doc/communication/20260904-0920-communication-update-unified-message-format.md.
//
// There are two envelope shapes:
//   - EventEnvelope: the unified EYE → Center envelope
//     {time, host, agentType, sessionID, sessionName, event{type, detail, status}}.
//   - Envelope: the Center → Eye command envelope {type, id, ts, payload}
//     (unchanged by the migration).
//
// EYE replies to Center commands via the unified `ack` event whose detail
// carries taskType = the command frame type and requestID = the command's id.
package protocol

import (
	"encoding/json"
	"fmt"
	"strings"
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
func GroupingModeForAgent(agent string) GroupingMode {
	switch agent {
	case "chatgpt", "workbuddy", "opencode", "claude":
		return GroupingModeByHost
	default:
		return GroupingModeByProcess
	}
}

type HostID string
type EyeID string

// EyeIdentity contains the stable identity inputs for one eye process. The
// pid is the process that owns the connection — for in-process plugins that is
// the agent software's own process, which is why the wire field is named
// agentPID.
type EyeIdentity struct {
	HostID         HostID
	AgentPID       int
	EyeStartedAtMs int64
}

// HookSource identifies the eye that produced a lifecycle HTTP hook. Hook
// processes are independent from eye WebSocket processes, so Center treats
// this as a claim until it exactly matches a registered eye.
type HookSource struct {
	HostID HostID `json:"hostID,omitempty"`
	EyeID  EyeID  `json:"eyeID,omitempty"`
	// SourceEyeID is the legacy alias of EyeID.
	SourceEyeID EyeID `json:"sourceEyeID,omitempty"`
	// AgentPID is the process that owns the connection (the agent software's
	// process for an in-process eye plugin; the hook forwarder's process for
	// hook-attributed hosts). Read it through PID().
	AgentPID int `json:"agentPID,omitempty"`
	// EyePID is the legacy wire name of AgentPID. Eyes and hook scripts
	// installed before the rename still send it; PID() accepts both.
	EyePID          int   `json:"eyePID,omitempty"`
	EyeStartedAtMs  int64 `json:"eyeStartedAtMs,omitempty"`
	AgentProcessPID *int  `json:"agentProcessPID,omitempty"`
}

// PID returns the claimed eye/agent process id, accepting the legacy `eyePID`
// wire name for sources that predate the rename.
func (s HookSource) PID() int {
	if s.AgentPID > 0 {
		return s.AgentPID
	}
	return s.EyePID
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
	return s.HostID != "" && s.RegisteredEyeID() != "" && s.PID() > 0 && s.EyeStartedAtMs > 0
}

// HasClaim distinguishes a legacy hook from an incomplete or unverified source
// assertion, which must not fall back to arbitrary eye metadata.
func (s HookSource) HasClaim() bool {
	return s.HostID != "" || s.EyeID != "" || s.SourceEyeID != "" || s.PID() > 0 || s.EyeStartedAtMs > 0 || s.AgentProcessPID != nil
}

// DeriveEyeID deterministically identifies an eye connection on a host.
func DeriveEyeID(identity EyeIdentity) EyeID {
	return EyeID(fmt.Sprintf("%s_%d_%d", identity.HostID, identity.AgentPID, identity.EyeStartedAtMs))
}

// EYE → Center unified event types (17; see the unified-message-format doc §3).
const (
	// Connection layer (sessionID empty, no status).
	EventRegister   = "register"
	EventHeartbeat  = "heartbeat"
	EventUnregister = "unregister"

	// Session & tool events (sessionID required, no status).
	EventUserTextInput   = "user_text_input"
	EventUserCommand     = "user_command"
	EventAgentTextOutput = "agent_text_output"
	EventAgentToolCall   = "agent_tool_call"
	// EventAgentSystemInfo is the agent host's system-level notice inside a
	// session — a failed turn or a provider/API error. It is NOT activity:
	// Center logs it (Session 系统信息) and must never refresh the quiet clock
	// or reset the reminder episode.
	EventAgentSystemInfo = "agent_system_info"
	EventSessionIdle     = "session_idle"
	EventSessionAbort    = "session_abort"
	EventSessionDeleted  = "session_deleted"
	EventBossQuiet       = "boss_quiet"
	EventBossStop        = "boss_stop"
	EventBossProgress    = "boss_progress"

	// Results & diagnostics.
	EventAck   = "ack"
	EventDebug = "debug"
	EventError = "error"
)

// EventStatus values for EventEnvelope.Event.Status.
const (
	StatusSuccess = "success"
	StatusFailure = "failure"
	StatusTimeout = "timeout"
)

// AckTaskType is the taskType value carried inside an `ack` detail: it mirrors
// the Center → Eye command frame type being acknowledged, so an ack pairs with
// its originating command through requestID.
const (
	AckTaskSendMessage   = "send.message"
	AckTaskAbort         = "abort"
	AckTaskBossStop      = "boss_stop"
	AckTaskOCSessionGet  = "oc.session.get"
	AckTaskOCSessionList = "oc.session.list"
	AckTaskOCStatusGet   = "oc.status.get"
	AckTaskOCAbort       = "oc.abort"
	AckTaskAgentMdSet    = "agent.md.set"
	AckTaskAgentMdCheck  = "agent.md.check"
)

// Center → Eye command frame types (unchanged by the migration).
const (
	FrameWelcome      = "welcome"
	FrameSendMessage  = "send.message"
	FrameAbort        = "abort"
	FrameAgentMdSet   = "agent.md.set"
	FrameAgentMdCheck = "agent.md.check"
	FrameOCSessionGet = "oc.session.get"
	FrameOCStatusGet  = "oc.status.get"
	FrameOCSessionLst = "oc.session.list"
	FrameOCAbort      = "oc.abort"
	// FrameError is the Center → Eye error command payload type (also used as
	// the fallback error reply for malformed inbound messages).
	FrameError = "error"
)

// Old EYE → Center frame types that the unified envelope superseded are gone;
// Center rejects any frame that still uses them (see wsserver.readLoop).

// EventEnvelope is the unified EYE → Center message
// {time, host, agentType, sessionID, sessionName, event{type, detail, status}}.
// time/host/agentType/event.type/event.detail are required; Center rejects a
// frame missing any of them.
type EventEnvelope struct {
	Time        int64  `json:"time"`
	Host        string `json:"host"`
	AgentType   string `json:"agentType"`
	SessionID   string `json:"sessionID,omitempty"`
	SessionName string `json:"sessionName,omitempty"`
	// ProjectName is the session's human-readable project/workspace name,
	// attached by the owning eye for its own sessions (see
	// ActivePayload.ProjectName). Empty when the reporting eye does not own
	// the session or the host has no project concept.
	ProjectName string `json:"projectName,omitempty"`
	// EyeID is the reporting eye's identity (hostID_agentPID_projectID). It
	// rides every session-scoped frame so Center can record which eye owns the
	// session and route later polls/commands back to exactly that eye.
	EyeID string `json:"eyeID,omitempty"`
	Event Event  `json:"event"`
}

// Event is the inner {type, detail, status} of the unified envelope.
type Event struct {
	Type   string          `json:"type"`
	Detail json.RawMessage `json:"detail"`
	Status string          `json:"status,omitempty"`
}

// Valid reports whether the envelope satisfies the required-field contract:
// time/host/agentType/event.type/event.detail all non-empty (see §2). Event
// type must be one of the 16 known types.
func (env EventEnvelope) Valid() bool {
	if env.Time <= 0 || env.Host == "" || env.AgentType == "" {
		return false
	}
	if env.Event.Type == "" {
		return false
	}
	if len(env.Event.Detail) == 0 || string(env.Event.Detail) == "null" {
		return false
	}
	return true
}

// AcceptedEventType reports whether t is one of the 17 unified event types.
func AcceptedEventType(t string) bool {
	switch t {
	case EventRegister, EventHeartbeat, EventUnregister,
		EventUserTextInput, EventUserCommand, EventAgentTextOutput, EventAgentToolCall,
		EventAgentSystemInfo,
		EventSessionIdle, EventSessionAbort, EventSessionDeleted,
		EventBossQuiet, EventBossStop,
		EventBossProgress, EventAck, EventDebug, EventError:
		return true
	default:
		return false
	}
}

// DetailObject decodes event.detail into the structured Detail map.
func (e Event) DetailObject() (Detail, error) {
	out := make(Detail)
	if len(e.Detail) == 0 {
		return out, nil
	}
	if err := json.Unmarshal(e.Detail, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// Detail carries the per-type structured payload. See the unification doc for
// the exact field contract; fields not modeled here still ride along inside
// event.detail as raw JSON.
type Detail map[string]json.RawMessage

// Parse unmarshals detail into out (json.Unmarshal semantics; nil-safe).
func (d Detail) Parse(out any) error {
	if len(d) == 0 {
		return nil
	}
	raw, err := json.Marshal(d)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, out)
}

// Str returns the string value of a detail field ("" when absent).
func (d Detail) Str(key string) string {
	raw, ok := d[key]
	if !ok {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	return ""
}

// Int returns the int value of a detail field (0 when absent).
func (d Detail) Int(key string) int {
	raw, ok := d[key]
	if !ok {
		return 0
	}
	var n int
	if json.Unmarshal(raw, &n) == nil {
		return n
	}
	return 0
}

// Int64 returns the int64 value of a detail field (0 when absent).
func (d Detail) Int64(key string) int64 {
	raw, ok := d[key]
	if !ok {
		return 0
	}
	var n int64
	if json.Unmarshal(raw, &n) == nil {
		return n
	}
	return 0
}

// Bool returns the bool value of a detail field (false when absent).
func (d Detail) Bool(key string) bool {
	raw, ok := d[key]
	if !ok {
		return false
	}
	var b bool
	if json.Unmarshal(raw, &b) == nil {
		return b
	}
	return false
}

// RegisterDetail is the `register` event detail (connection layer).
type RegisterDetail struct {
	Name           string       `json:"name"`
	EyeInstanceID  string       `json:"eyeInstanceID"`
	EyeID          EyeID        `json:"eyeID"`
	GroupingMode   GroupingMode `json:"groupingMode"`
	EyeStartedAtMs int64        `json:"eyeStartedAtMs"`
	Version        string       `json:"version"`
	Abilities      []string     `json:"abilities,omitempty"`
	Token          string       `json:"token,omitempty"`
	Directory      string       `json:"directory,omitempty"`
	Project        string       `json:"project,omitempty"`
	Worktree       string       `json:"worktree,omitempty"`
	ServerURL      string       `json:"serverUrl,omitempty"`
	// AgentPID is the process that owns this connection: the agent software's
	// own process for an in-process eye plugin (the hook forwarder's process
	// for hook-attributed hosts). Read it through PID().
	AgentPID int `json:"agentPID,omitempty"`
	// EyePID is the legacy wire name of AgentPID, still sent by eyes installed
	// before the rename; PID() accepts both.
	EyePID          int    `json:"eyePID,omitempty"`
	OpenCodeVersion string `json:"opencodeVersion,omitempty"`
	Nonce           string `json:"nonce,omitempty"`
	EyeProcessId    int    `json:"eyeProcessId,omitempty"`
	ParentProcessId int    `json:"parentProcessId,omitempty"`
	StartedAtUnixMs int64  `json:"startedAtUnixMs,omitempty"`
	AgentProcessPID *int   `json:"agentProcessPID,omitempty"`
}

// PID returns the registering process id, accepting the legacy `eyePID` wire
// name for eyes that predate the rename.
func (d RegisterDetail) PID() int {
	if d.AgentPID > 0 {
		return d.AgentPID
	}
	return d.EyePID
}

// HeartbeatDetail is the empty `heartbeat` event detail.
type HeartbeatDetail struct{}

// UnregisterDetail is the `unregister` event detail.
type UnregisterDetail struct {
	Reason string `json:"reason,omitempty"`
}

// ActiveTextDetail is the `agent_text_output` event detail.
type ActiveTextDetail struct {
	Model     string `json:"model,omitempty"`
	Directory string `json:"directory,omitempty"`
	// ParentSessionID is the session's direct parent (unified field name,
	// identical to the Session Sheet column). Empty for roots.
	ParentSessionID string `json:"parentSessionID,omitempty"`
	// ParentID is the legacy field name; old eyes still send it. Resolve with
	// DirectParent instead of reading either field directly.
	ParentID  string `json:"parentID,omitempty"`
	UpdatedAt int64  `json:"updatedAt,omitempty"`
}

// AgentSystemInfoDetail is the `agent_system_info` event detail: the host's
// system-level notice for a failed turn / provider error. Log-only — the
// reason/message are for the session log line; the event is never treated as
// activity.
type AgentSystemInfoDetail struct {
	Reason    string `json:"reason,omitempty"`
	Message   string `json:"message,omitempty"`
	Directory string `json:"directory,omitempty"`
}

// ActiveToolDetail is the `agent_tool_call` event detail.
type ActiveToolDetail struct {
	ToolName  string `json:"toolName,omitempty"`
	Model     string `json:"model,omitempty"`
	Directory string `json:"directory,omitempty"`
	// ParentSessionID / ParentID: see ActiveTextDetail.
	ParentSessionID string `json:"parentSessionID,omitempty"`
	ParentID        string `json:"parentID,omitempty"`
	UpdatedAt       int64  `json:"updatedAt,omitempty"`
}

// UserTextInputDetail is the `user_text_input` event detail.
type UserTextInputDetail struct {
	Model     string `json:"model,omitempty"`
	Directory string `json:"directory,omitempty"`
	// ParentSessionID / ParentID / Ancestors: only the direct parent is a
	// fact Center stores; the chain is derived from parentSessionID links.
	// parentSessionID is the unified name; the other two are legacy.
	ParentSessionID string   `json:"parentSessionID,omitempty"`
	Ancestors       []string `json:"ancestors,omitempty"`
	ParentID        string   `json:"parentID,omitempty"`
	UpdatedAt       int64    `json:"updatedAt,omitempty"`
}

// CommandDetail is the `user_command` event detail.
type CommandDetail struct {
	Command string   `json:"command"`
	Args    ArgsList `json:"args,omitempty"`
	// Directory of the session the command targets.
	Directory string `json:"directory,omitempty"`
	// ParentSessionID / parentID / ancestors: see UserTextInputDetail.
	ParentSessionID string   `json:"parentSessionID,omitempty"`
	Ancestors       []string `json:"ancestors,omitempty"`
	ParentID        string   `json:"parentID,omitempty"`
	UpdatedAt       int64    `json:"updatedAt,omitempty"`
}

// DirectParent resolves a session's immediate parent across the field names
// seen on the wire. The unified parentSessionID (same name as the Session
// Sheet column) wins; the legacy parentID is next; a legacy ancestor chain
// falls back to its last element, which is the immediate parent. Empty when
// the session has no parent.
func DirectParent(parentSessionID, parentID string, ancestors []string) string {
	if p := strings.TrimSpace(parentSessionID); p != "" {
		return p
	}
	if p := strings.TrimSpace(parentID); p != "" {
		return p
	}
	for i := len(ancestors) - 1; i >= 0; i-- {
		if p := strings.TrimSpace(ancestors[i]); p != "" {
			return p
		}
	}
	return ""
}

// ArgsList decodes both "a" (single scalar) and ["a","b"] (array) so hosts
// that serialize one command argument as a plain string stay parseable — with
// a strictly-typed []string this would drop the whole detail and render a
// user_command with an empty detail (e.g. the subFunction 监控表 cannot tell
// /boss 1 from other commands).
type ArgsList []string

// UnmarshalJSON accepts a JSON string or an array of strings.
func (a *ArgsList) UnmarshalJSON(b []byte) error {
	if len(b) > 0 && b[0] == '"' {
		var one string
		if err := json.Unmarshal(b, &one); err != nil {
			return err
		}
		*a = ArgsList{one}
		return nil
	}
	var arr []string
	if err := json.Unmarshal(b, &arr); err != nil {
		return err
	}
	*a = ArgsList(arr)
	return nil
}

// AbortDetail is the `session_abort` event detail.
type AbortDetail struct {
	Directory string `json:"directory,omitempty"`
}

// IdleDetail is the `session_idle` event detail.
type IdleDetail struct {
	Directory string `json:"directory,omitempty"`
}

// DeletedDetail is the `session_deleted` event detail.
type DeletedDetail struct {
	Directory string `json:"directory,omitempty"`
}

// BossQuietDetail is the `boss_quiet` event detail (minutes 1–1440).
type BossQuietDetail struct {
	Minutes   int    `json:"minutes"`
	Directory string `json:"directory,omitempty"`
}

// BossStopDetail is the `boss_stop` event detail. requestID is the UUID the
// EYE generated for this stop request; Center echoes it back in the ack.
type BossStopDetail struct {
	RequestID string `json:"requestID"`
	Directory string `json:"directory,omitempty"`
	Worktree  string `json:"worktree,omitempty"`
}

// BossProgressDetail is the `boss_progress` event detail. Both estimate fields
// omitted = a skip report; see BossProgressToolPayload.
type BossProgressDetail struct {
	ProgressPercent  *int   `json:"progressPercent,omitempty"`
	RemainingSeconds *int64 `json:"remainingSeconds,omitempty"`
	Directory        string `json:"directory,omitempty"`
	Worktree         string `json:"worktree,omitempty"`
}

// AckDetail is the `ack` event detail (status is required and carried on the
// envelope event). TaskType mirrors the Center → Eye command type being
// acknowledged; RequestID mirrors the command's request id.
type AckDetail struct {
	TaskType  string `json:"taskType"`
	RequestID string `json:"requestID"`
	// Status is the envelope's event.status value (always set for ack).
	Status    string      `json:"status,omitempty"`
	Session   *OCSession  `json:"session,omitempty"`
	Sessions  []OCSession `json:"sessions,omitempty"`
	StatusObj *OCStatus   `json:"statusObj,omitempty"`
	// Raw carries task-specific response data (e.g. the agent.md.set/check
	// written/missing report, or a status value) as unmodeled detail fields.
	Raw json.RawMessage `json:"-"`
}

// UnmarshalJSON decodes the ack detail, keeping every unrecognized field in
// Raw so a response payload that is not part of the ack model still round-trips
// to the pending-request consumer.
func (d *AckDetail) UnmarshalJSON(data []byte) error {
	type ackAlias AckDetail
	var alias ackAlias
	if err := json.Unmarshal(data, &alias); err != nil {
		return err
	}
	*d = AckDetail(alias)
	var rest map[string]json.RawMessage
	if err := json.Unmarshal(data, &rest); err != nil {
		return err
	}
	raw, err := json.Marshal(rest)
	if err != nil {
		return err
	}
	d.Raw = raw
	return nil
}

// SessionID returns the ack's session id from the response payload (the
// send.message / abort / agent.md acks echo it), when present.
func (d AckDetail) SessionID() string {
	var probe struct {
		SessionID string `json:"sessionID"`
	}
	if len(d.Raw) > 0 && json.Unmarshal(d.Raw, &probe) == nil && probe.SessionID != "" {
		return probe.SessionID
	}
	return ""
}

// DebugDetail is the `debug` event detail (diagnostic channel, no business
// status). Detail is the bounded free-text summary (≤500 chars, sanitized).
type DebugDetail struct {
	Source     string `json:"source"`
	Event      string `json:"event"`
	Kind       string `json:"kind"`
	Detail     string `json:"detail"`
	DurationMs int64  `json:"durationMs,omitempty"`
}

// ErrorDetail is the `error` event detail (status required, failure).
type ErrorDetail struct {
	Reason  string `json:"reason"`
	Message string `json:"message,omitempty"`
}

// Envelope is the Center → Eye command envelope {type, id, ts, payload} —
// unchanged by this migration. Commands are welcome, send.message, abort,
// agent.md.set, agent.md.check, oc.session.get, oc.status.get,
// oc.session.list, oc.abort.
type Envelope struct {
	Type    string          `json:"type"`
	ID      string          `json:"id,omitempty"`
	TS      int64           `json:"ts"`
	Payload json.RawMessage `json:"payload"`
}

// RegisterPayload is built by the eyeregister path from the unified
// `register` EventEnvelope. Kept as the internal RegistrationPayload / the
// value stored on the conn (the app's OnRegister contract).
type RegisterPayload struct {
	// Token is the shared OpenBoss auth token read from
	// ~/.openboss/center-token.
	Token string `json:"token,omitempty"`
	// Name is the plugin identity the register frame claims. Center's sealed
	// compatibility policy (pluginpolicy) requires it to exactly equal the
	// policy name, and its Version to be >= the policy's minCompatible.
	Name            string       `json:"name"`
	EyeInstanceID   string       `json:"eyeInstanceID"`
	HostID          HostID       `json:"hostID"`
	GroupingMode    GroupingMode `json:"groupingMode"`
	AgentPID        int          `json:"agentPID"`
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

// WelcomePayload is sent by Center in response to register. Reserved for
// future handshake fields.
type WelcomePayload struct {
}

// UnregisterPayload carries an optional reason.
type UnregisterPayload struct {
	Reason string `json:"reason,omitempty"`
}

// ActivePayload reports a non-stop message observed by Eye. In the unified
// protocol it is the demand-side projection of the user_text_input /
// agent_text_output / agent_tool_call events; kept as the payload type of the
// app's handleActive path.
type ActivePayload struct {
	SessionID string `json:"sessionID"`
	// ParentSessionID is the session's direct parent (unified field name).
	ParentSessionID string `json:"parentSessionID,omitempty"`
	// ParentID / Ancestors are the legacy field names old eyes still send.
	// Callers resolve the direct parent with DirectParent.
	ParentID  string   `json:"parentID,omitempty"`
	Ancestors []string `json:"ancestors,omitempty"`
	// UpdatedAt is the host's own record-update time (unix seconds) for this
	// session, carried so Center can stamp the sheet row and arbitrate
	// hierarchy conflicts. 0 when the host does not report it.
	UpdatedAt   int64  `json:"updatedAt,omitempty"`
	SessionName string `json:"sessionName,omitempty"`
	Directory   string `json:"directory,omitempty"`
	// User is true when the activity is a genuine new user message, which is
	// allowed to revive a stopped session; agent wrap-up activity is not.
	User bool `json:"user,omitempty"`
	// Tool is true when the AI message contained a tool call. It resets the
	// reminder count and, unless the tool is an OpenBoss-provided one, revives
	// a stopped session.
	Tool bool `json:"tool,omitempty"`
	// ToolName is the invoked tool's name, when the eye can report it.
	ToolName string `json:"toolName,omitempty"`
	// Model is the session's current model (providerID/modelID) reported by
	// the eye alongside activity.
	Model string `json:"model,omitempty"`
	// ProjectName is the session's human-readable project/workspace name,
	// carried on the envelope by the owning eye (its own sessions only). The
	// sheet stores it as Node.ProjectName so the Session Sheet can group by
	// project without waiting for a successful session poll.
	ProjectName string `json:"projectName,omitempty"`
	// System is true when the event is a system notice (agent_system_info: a
	// failed turn / provider error). Log-only: it must never refresh the quiet
	// clock or reset the reminder episode — a failing session is stuck, not
	// working.
	System bool `json:"system,omitempty"`
	// Reason is the short error label carried with a system notice.
	Reason string `json:"reason,omitempty"`
	// Message is the host's error text carried with a system notice (Center
	// truncates it before logging).
	Message string `json:"message,omitempty"`
}

// AbortEventPayload is reported when a session run is forcibly interrupted.
type AbortEventPayload struct {
	SessionID string `json:"sessionID"`
	Directory string `json:"directory,omitempty"`
	// Agent/HostID are stamped by Center from the reporting connection.
	Agent  string `json:"-"`
	HostID string `json:"-"`
}

// IdleEventPayload is reported when an agent run finishes and waits for input.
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
	// ParentSessionID is the direct parent (unified name); Ancestors is the
	// legacy chain.
	ParentSessionID string   `json:"parentSessionID,omitempty"`
	Ancestors       []string `json:"ancestors,omitempty"`
}

// SessionInfoPayload is the session title reported by the eye (unified
// envelope's sessionName), forwarded so Center can update the sheet name.
type SessionInfoPayload struct {
	SessionID string `json:"sessionID"`
	Title     string `json:"title"`
	Directory string `json:"directory,omitempty"`
}

// BossToolPayload is sent when boss custom tool is invoked.
type BossToolPayload struct {
	SessionID string `json:"sessionID"`
	Minutes   int    `json:"minutes"`
	// Agent/HostID are stamped by Center from the reporting connection (not
	// on the wire) so canvas writes can create a row with a full identity.
	Agent  string `json:"-"`
	HostID string `json:"-"`
}

// BossStopToolPayload is sent when boss_stop custom tool is invoked.
type BossStopToolPayload struct {
	SessionID string `json:"sessionID"`
	Directory string `json:"directory,omitempty"`
	Worktree  string `json:"worktree,omitempty"`
	Agent     string `json:"-"`
	HostID    string `json:"-"`
}

// BossProgressToolPayload is sent when the boss_progress custom tool is
// invoked: the agent's own estimate of completion (0..100) and/or of
// remaining time (seconds). Either field may be omitted.
type BossProgressToolPayload struct {
	SessionID        string `json:"sessionID"`
	ProgressPercent  *int   `json:"progressPercent,omitempty"`
	RemainingSeconds *int64 `json:"remainingSeconds,omitempty"`
	Directory        string `json:"directory,omitempty"`
	Worktree         string `json:"worktree,omitempty"`
	Agent            string `json:"-"`
	HostID           string `json:"-"`
}

// OCSession mirrors the relevant subset of an OpenCode session.
type OCSession struct {
	ID string `json:"id"`
	// ParentSessionID is the direct parent session ID (unified name).
	ParentSessionID string `json:"parentSessionID,omitempty"`
	// ParentID is the legacy name; resolve with DirectParent.
	ParentID string `json:"parentID,omitempty"`
	Title    string `json:"title,omitempty"`
	Archived *int64 `json:"archived,omitempty"`
	Model    string `json:"model,omitempty"`
	// UpdatedAt is the host's record-update time (unix seconds) for this
	// session, when the host reports one.
	UpdatedAt int64 `json:"updatedAt,omitempty"`
	// Project is the session's owning project identity as reported by the
	// eye. The concept's name differs per agent (opencode "project",
	// workbuddy "空间"/project) but the value is the agent's own project
	// key. "-1" (or empty) means the host has no project concept for this
	// session (a plain default chat); Center then never pins the session to
	// a foreign workspace when routing poll queries.
	Project string `json:"project,omitempty"`
	// ProjectName is the human-readable name of the session's project, when
	// the eye reports one (opencode project name, workspace label, …). Empty
	// when the host has no name or none was reported.
	ProjectName string `json:"projectName,omitempty"`
}

// OCSessionPayload is the response to oc.session.get / oc.session.list,
// produced from the ack detail of those tasks.
type OCSessionPayload struct {
	RequestID string      `json:"requestID"`
	Session   *OCSession  `json:"session,omitempty"`
	Sessions  []OCSession `json:"sessions,omitempty"`
}

// OCStatus mirrors GET /session/status.
type OCStatus struct {
	Busy map[string]interface{} `json:"busy,omitempty"`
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

// SendMessagePayload is Center → Eye: inject one typed message into a
// session. TaskID is unique per action and echoed back in the ack so Center
// knows which task (and of which type) was executed.
type SendMessagePayload struct {
	SessionID string         `json:"sessionID"`
	TaskID    string         `json:"taskID"`
	Type      string         `json:"type"`
	Content   string         `json:"content"`
	Extend    map[string]any `json:"extend,omitempty"`
}

// SendMessageAckPayload confirms that Eye accepted and executed the message.
// Arrives in the unified `ack` event (taskType=send.message).
type SendMessageAckPayload struct {
	SessionID     string `json:"sessionID"`
	TaskID        string `json:"taskID"`
	Type          string `json:"type"`
	EyeInstanceID string `json:"eyeInstanceID"`
}

// AgentMdSetPayload is Center → Eye (agent.md.set).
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

// AgentMdCheckAckPayload reports the state of the agent's AGENTS.md
// fingerprint block back to Center.
type AgentMdCheckAckPayload struct {
	EyeInstanceID string `json:"eyeInstanceID"`
	Path          string `json:"path"`
	Missing       bool   `json:"missing"`
	Hash          string `json:"hash,omitempty"`
	Content       string `json:"content,omitempty"`
}

// AbortAckPayload confirms that Eye executed the abort (taskType=abort).
type AbortAckPayload struct {
	SessionID     string `json:"sessionID"`
	RequestID     string `json:"requestID"`
	EyeInstanceID string `json:"eyeInstanceID"`
}

// AbortPayload is Center → Eye.
type AbortPayload struct {
	SessionID string `json:"sessionID"`
	// RequestID correlates the ack that comes back with this dispatch. Empty
	// when the sender doesn't expect a receipt.
	RequestID string `json:"requestID,omitempty"`
}

// ErrorPayload is the `error` event projection (bidirectional in spirit; here
// it is the EYE → Center `error` detail and the Center → EYE error command
// payload both).
type ErrorPayload struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Context string `json:"context,omitempty"`
}

// DebugInfoPayload is the `debug` event detail projection: source/event/kind
// plus optional sessionID/requestID/detail/durationMs. Debug data is bounded
// and sanitized; never tokens, credentials, raw prompts/responses, or
// arbitrary object dumps.
type DebugInfoPayload struct {
	Source string `json:"source"`
	Event  string `json:"event"`
	Kind   string `json:"kind"`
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

// Now returns the unix-seconds timestamp used in command envelopes.
func Now() int64 {
	return time.Now().Unix()
}
