package app

import "github.com/woohahahaaa/wogo/central/internal/activitylog"

type EventLog = activitylog.Log
type EventEntry = activitylog.Entry
type ActivityRecord = activitylog.Record
type ActivitySnapshot = activitylog.Snapshot

const (
	ActivityOriginSession          = activitylog.OriginSession
	ActivityOriginCentral          = activitylog.OriginCentral
	ActivityActionUserInputText    = activitylog.ActionUserInputText
	ActivityActionUserInputCommand = activitylog.ActionUserInputCommand
	ActivityActionAgentOutputText  = activitylog.ActionAgentOutputText
	ActivityActionSendReminding    = activitylog.ActionSendReminding
	ActivityResultNone             = activitylog.ResultNone
	ActivityResultSuccess          = activitylog.ResultSuccess
)

func NewEventLog() *EventLog { return activitylog.New() }
