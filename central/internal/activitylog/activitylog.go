package activitylog

import (
	"sync"
	"time"

	"github.com/woohahahaaa/wogo/central/internal/sheet"
)

const (
	OriginSession = "session"
	OriginCentral = "central"

	ActionSystemInformation          = "system_information"
	ActionUserInputText              = "user_input_text"
	ActionUserInputCommand           = "user_input_command"
	ActionAgentOutputText            = "agent_output_text"
	ActionAgentToolCall              = "agent_tool_call"
	ActionSessionIdle                = "session_idle"
	ActionSessionAborted             = "session_aborted"
	ActionSessionDeleted             = "session_deleted"
	ActionQueryStatus                = "query_status"
	ActionTimeoutNoActivity          = "timeout_no_activity"
	ActionSubsessionRunning          = "subsession_running"
	ActionSubsessionFinished         = "subsession_finished"
	ActionSendReminding              = "send_reminding"
	ActionSendRemindingMax           = "send_reminding_maximum"
	ActionSendAbort                  = "send_abort"
	ActionRemindReceipt              = "remind_receipt"
	ActionAbortReceipt               = "abort_receipt"
	ActionServingBridgeClaimed       = "serving_bridge_claimed"
	ActionServingBridgeSwitched      = "serving_bridge_switched"
	ActionServingBridgeDisconnect    = "serving_bridge_disconnect"
	ActionServingBridgeGraceStarted  = "serving_bridge_disconnect_grace_started"
	ActionServingBridgeReconnect     = "serving_bridge_reconnect"
	ActionServingBridgeGraceExpired  = "serving_bridge_disconnect_grace_expired"
	ActionServingBridgeStaleDetected = "serving_bridge_stale_detected"
	ActionServingBridgeStaleTakeover = "serving_bridge_stale_takeover"
	ActionServingBridgeEventReplayed = "serving_bridge_event_replayed"
	ActionServingBridgeCommandRouted = "serving_bridge_command_routed"
	ActionServingBridgeRouteFailed   = "serving_bridge_command_route_failed"
	ActionServingBridgeHookClaimed   = "serving_bridge_hook_claimed"
	ActionServingBridgeHookRejected  = "serving_bridge_hook_claim_rejected"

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

type ServingBridgeSnapshot struct {
	Agent           string `json:"agent,omitempty"`
	HostID          string `json:"hostID,omitempty"`
	BridgeID        string `json:"bridgeID,omitempty"`
	Location        string `json:"location,omitempty"`
	PID             int    `json:"pid,omitempty"`
	ConnectionState string `json:"connectionState,omitempty"`
	GraceState      string `json:"graceState,omitempty"`
	LastTransition  string `json:"lastTransition,omitempty"`
}

type Entry struct {
	ID            int64                 `json:"id"`
	Timestamp     int64                 `json:"timestamp"`
	Origin        string                `json:"origin"`
	Action        string                `json:"action"`
	Result        string                `json:"result"`
	Detail        string                `json:"detail"`
	Snapshot      Snapshot              `json:"snapshot"`
	ServingBridge ServingBridgeSnapshot `json:"servingBridge,omitempty"`
}

type Record struct {
	SessionID     string
	Origin        string
	Action        string
	Result        string
	Detail        string
	Snapshot      Snapshot
	ServingBridge ServingBridgeSnapshot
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
	mu             sync.Mutex
	nextID         int64
	sessions       map[string][]Entry
	servingBridges map[string]ServingBridgeSnapshot
}

func New() *Log {
	return &Log{sessions: make(map[string][]Entry), servingBridges: make(map[string]ServingBridgeSnapshot)}
}

func (l *Log) Record(record Record) {
	if record.SessionID == "" {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.nextID++
	if record.ServingBridge != (ServingBridgeSnapshot{}) {
		l.servingBridges[record.SessionID] = record.ServingBridge
	}
	entry := Entry{ID: l.nextID, Timestamp: time.Now().UnixMilli(), Origin: record.Origin, Action: record.Action, Result: record.Result, Detail: record.Detail, Snapshot: record.Snapshot, ServingBridge: l.servingBridges[record.SessionID]}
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
