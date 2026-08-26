package activitylog

import (
	"sync"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/sheet"
)

const (
	OriginSession = "session"
	OriginCentral = "central"

	ActionSystemInformation  = "system_information"
	ActionUserInputText      = "user_input_text"
	ActionUserInputCommand   = "user_input_command"
	ActionAgentOutputText    = "agent_output_text"
	ActionAgentToolCall      = "agent_tool_call"
	ActionSessionIdle        = "session_idle"
	ActionSessionAborted     = "session_aborted"
	ActionSessionDeleted     = "session_deleted"
	ActionQueryStatus        = "query_status"
	ActionTimeoutNoActivity  = "timeout_no_activity"
	ActionSubsessionRunning  = "subsession_running"
	ActionSubsessionFinished = "subsession_finished"
	ActionSendReminding      = "send_reminding"
	ActionSendRemindingMax   = "send_reminding_maximum"
	ActionSendAbort          = "send_abort"
	ActionRemindReceipt      = "remind_receipt"
	ActionAbortReceipt       = "abort_receipt"
	ActionOwnerClaimed       = "owner_claimed"
	ActionOwnerSwitched      = "owner_switched"
	ActionOwnerDisconnect    = "owner_disconnect"
	ActionOwnerGraceStarted  = "owner_disconnect_grace_started"
	ActionOwnerReconnect     = "owner_reconnect"
	ActionOwnerGraceExpired  = "owner_disconnect_grace_expired"
	ActionOwnerStaleDetected = "owner_stale_detected"
	ActionOwnerStaleTakeover = "owner_stale_takeover"
	ActionOwnerEventReplayed = "owner_event_replayed"
	ActionOwnerCommandRouted = "owner_command_routed"
	ActionOwnerRouteFailed   = "owner_command_route_failed"
	ActionOwnerHookClaimed   = "owner_hook_claimed"
	ActionOwnerHookRejected  = "owner_hook_claim_rejected"

	ResultNone     = "--"
	ResultSuccess  = "success"
	ResultFailure  = "failure"
	ResultTimeout  = "timeout"
	ResultNotFound = "not_found"
)

type Snapshot struct {
	State         string `json:"state"`
	ReminderCount int    `json:"reminderCount,omitempty"`
	ReminderLimit int    `json:"reminderLimit,omitempty"`
}

type OwnerSnapshot struct {
	Agent           string `json:"agent,omitempty"`
	HostID          string `json:"hostID,omitempty"`
	BridgeID        string `json:"bridgeID,omitempty"`
	PID             int    `json:"pid,omitempty"`
	ConnectionState string `json:"connectionState,omitempty"`
	GraceState      string `json:"graceState,omitempty"`
	LastTransition  string `json:"lastTransition,omitempty"`
}

type Entry struct {
	ID        int64         `json:"id"`
	Timestamp int64         `json:"timestamp"`
	Origin    string        `json:"origin"`
	Action    string        `json:"action"`
	Result    string        `json:"result"`
	Detail    string        `json:"detail"`
	Snapshot  Snapshot      `json:"snapshot"`
	Owner     OwnerSnapshot `json:"owner,omitempty"`
}

type Record struct {
	SessionID string
	Origin    string
	Action    string
	Result    string
	Detail    string
	Snapshot  Snapshot
	Owner     OwnerSnapshot
}

type Recorder interface {
	Record(Record)
}

func SnapshotFromNode(node *sheet.Node, reminderLimit int) Snapshot {
	if node == nil {
		return Snapshot{State: sheet.StateDeleted}
	}
	if node.ReminderedCount > 0 && node.State == sheet.StateRunning {
		return Snapshot{State: "reminding", ReminderCount: node.ReminderedCount, ReminderLimit: reminderLimit}
	}
	return Snapshot{State: node.State}
}

type Log struct {
	mu       sync.Mutex
	nextID   int64
	sessions map[string][]Entry
	owners   map[string]OwnerSnapshot
}

func New() *Log {
	return &Log{sessions: make(map[string][]Entry), owners: make(map[string]OwnerSnapshot)}
}

func (l *Log) Record(record Record) {
	if record.SessionID == "" {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.nextID++
	if record.Owner != (OwnerSnapshot{}) {
		l.owners[record.SessionID] = record.Owner
	}
	entry := Entry{ID: l.nextID, Timestamp: time.Now().UnixMilli(), Origin: record.Origin, Action: record.Action, Result: record.Result, Detail: record.Detail, Snapshot: record.Snapshot, Owner: l.owners[record.SessionID]}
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
