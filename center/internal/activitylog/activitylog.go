package activitylog

import (
	"sync"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

const (
	OriginSession = "session"
	OriginCenter = "center"

	ActionSystemInformation      = "system_information"
	ActionSessionActive          = "session_active"
	ActionSessionInfo            = "session_info"
	ActionUserInputText          = "user_input_text"
	ActionUserInputCommand       = "user_input_command"
	ActionAgentOutputText        = "agent_output_text"
	ActionAgentToolCall          = "agent_tool_call"
	ActionSessionIdle            = "session_idle"
	ActionSessionAborted         = "session_aborted"
	ActionSessionStopped         = "session_stopped"
	ActionSessionDeleted         = "session_deleted"
	ActionQueryStatus            = "query_status"
	ActionTimeoutNoActivity      = "timeout_no_activity"
	ActionSubsessionWorking      = "subsession_working"
	ActionSubsessionFinished     = "subsession_finished"
	ActionSendReminding          = "send_reminding"
	ActionSendRemindingMax       = "send_reminding_maximum"
	ActionSendAbort              = "send_abort"
	ActionRemindReceipt          = "remind_receipt"
	ActionAbortReceipt           = "abort_receipt"
	ActionMessageReceipt         = "message_receipt"
	ActionPairedEyeClaimed       = "paired_eye_claimed"
	ActionPairedEyeSwitched      = "paired_eye_switched"
	ActionPairedEyeUnpaired      = "paired_eye_unpaired"
	ActionPairedEyeDisconnect    = "paired_eye_disconnect"
	ActionPairedEyeGraceStarted  = "paired_eye_disconnect_grace_started"
	ActionPairedEyeReconnect     = "paired_eye_reconnect"
	ActionPairedEyeGraceExpired  = "paired_eye_disconnect_grace_expired"
	ActionPairedEyeStaleDetected = "paired_eye_stale_detected"
	ActionPairedEyeStaleTakeover = "paired_eye_stale_takeover"
	ActionPairedEyeEventReplayed = "paired_eye_event_replayed"
	ActionPairedEyeCommandRouted = "paired_eye_command_routed"
	ActionPairedEyeRouteFailed   = "paired_eye_command_route_failed"
	ActionPairedEyeHookClaimed   = "paired_eye_hook_claimed"
	ActionPairedEyeHookRejected  = "paired_eye_hook_claim_rejected"
	ActionFrameReceived          = "frame_received"

	ResultNone     = "--"
	ResultSuccess  = "success"
	ResultFailure  = "failure"
	ResultTimeout  = "timeout"
	ResultNotFound = "not_found"
)

// SnapshotStateReminding is the activity-log display hint SnapshotFromNode
// emits for a node that is still class-active but has already been reminded at
// least once ("reminding 2/5"). It is not a lifecycle state and never a
// canvas-written value; the producer (SnapshotFromNode) and the formatter
// (app.sessionTestState) share this constant so the literal cannot drift.
const SnapshotStateReminding = "reminding"

type Snapshot struct {
	State         string `json:"state"`
	StateColor    string `json:"stateColor"`
	ReminderCount int    `json:"reminderCount,omitempty"`
	ReminderLimit int    `json:"reminderLimit,omitempty"`
}

type PairedEyeSnapshot struct {
	Agent           string `json:"agent,omitempty"`
	HostID          string `json:"hostID,omitempty"`
	EyeID           string `json:"eyeID,omitempty"`
	Location        string `json:"location,omitempty"`
	PID             int    `json:"pid,omitempty"`
	ConnectionState string `json:"connectionState,omitempty"`
	GraceState      string `json:"graceState,omitempty"`
	LastTransition  string `json:"lastTransition,omitempty"`
}

type Entry struct {
	ID        int64             `json:"id"`
	Timestamp int64             `json:"timestamp"`
	Origin    string            `json:"origin"`
	Action    string            `json:"action"`
	Result    string            `json:"result"`
	Detail    string            `json:"detail"`
	Snapshot  Snapshot          `json:"snapshot"`
	PairedEye PairedEyeSnapshot `json:"pairedEye,omitempty"`
}

type Record struct {
	SessionID string
	Origin    string
	Action    string
	Result    string
	Detail    string
	Snapshot  Snapshot
	PairedEye PairedEyeSnapshot
}

type Recorder interface {
	Record(Record)
}

func SnapshotFromNode(node *sheet.Node, reminderLimit int) Snapshot {
	if node == nil {
		// No node to describe: report nothing rather than inventing a state
		// name (the caller phrases the "session is gone" case itself).
		return Snapshot{}
	}
	// "reminding" is an activity-log hint, not a lifecycle state: the session is
	// still active but has already been reminded at least once. Read the canvas
	// -written class instead of comparing a state name, so a renamed active
	// state keeps the hint.
	if node.ReminderedCount > 0 && node.StateClassValue() == sheet.StateClassActive {
		return Snapshot{State: SnapshotStateReminding, StateColor: node.StateColor, ReminderCount: node.ReminderedCount, ReminderLimit: reminderLimit}
	}
	return Snapshot{State: node.State, StateColor: node.StateColor}
}

type Log struct {
	mu         sync.Mutex
	nextID     int64
	sessions   map[string][]Entry
	pairedEyes map[string]PairedEyeSnapshot
}

func New() *Log {
	return &Log{sessions: make(map[string][]Entry), pairedEyes: make(map[string]PairedEyeSnapshot)}
}

func (l *Log) Record(record Record) {
	if record.SessionID == "" {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.nextID++
	if record.PairedEye != (PairedEyeSnapshot{}) {
		l.pairedEyes[record.SessionID] = record.PairedEye
	}
	entry := Entry{ID: l.nextID, Timestamp: time.Now().UnixMilli(), Origin: record.Origin, Action: record.Action, Result: record.Result, Detail: record.Detail, Snapshot: record.Snapshot, PairedEye: l.pairedEyes[record.SessionID]}
	entries := append(l.sessions[record.SessionID], entry)
	if len(entries) > 200 {
		entries = append([]Entry(nil), entries[len(entries)-200:]...)
	}
	l.sessions[record.SessionID] = entries
}

func (l *Log) Entries(sessionID string) []Entry {
	l.mu.Lock()
	defer l.mu.Unlock()
	entries := l.sessions[sessionID]
	if len(entries) == 0 {
		return []Entry{}
	}
	return append([]Entry(nil), entries...)
}

func (l *Log) Clear(sessionID string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.sessions, sessionID)
}
