package app

import (
	"encoding/json"
	"strconv"

	"github.com/woohahahaaa/wogo/central/internal/activitylog"
)

type EventLog = activitylog.Log
type EventEntry = activitylog.Entry
type ActivityRecord = activitylog.Record
type ActivitySnapshot = activitylog.Snapshot

type sessionTestLogEntry struct {
	ID            int64                      `json:"id"`
	TS            int64                      `json:"ts"`
	Origin        string                     `json:"origin"`
	Action        string                     `json:"action"`
	Result        string                     `json:"result"`
	State         string                     `json:"state"`
	ServingBridge map[string]json.RawMessage `json:"servingBridge,omitempty"`
}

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

func projectSessionTestLog(entries []activitylog.Entry) []sessionTestLogEntry {
	projected := make([]sessionTestLogEntry, 0, len(entries))
	for _, entry := range entries {
		projected = append(projected, sessionTestLogEntry{
			ID:            entry.ID,
			TS:            entry.Timestamp,
			Origin:        sessionTestOrigin(entry.Origin),
			Action:        sessionTestAction(entry.Action),
			Result:        sessionTestResult(entry.Result),
			State:         sessionTestState(entry.Snapshot),
			ServingBridge: projectServingBridge(entry.ServingBridge),
		})
	}
	return projected
}

func projectServingBridge(servingBridge activitylog.ServingBridgeSnapshot) map[string]json.RawMessage {
	if servingBridge == (activitylog.ServingBridgeSnapshot{}) {
		return nil
	}
	raw, err := json.Marshal(servingBridge)
	if err != nil {
		return nil
	}
	var projected map[string]json.RawMessage
	if err := json.Unmarshal(raw, &projected); err != nil {
		return nil
	}
	return projected
}

func sessionTestOrigin(origin string) string {
	switch origin {
	case activitylog.OriginSession:
		return "Session"
	case activitylog.OriginCentral:
		return "Central"
	default:
		return origin
	}
}

func sessionTestAction(action string) string {
	switch action {
	case activitylog.ActionSystemInformation:
		return "Session 系统信息"
	case activitylog.ActionUserInputText:
		return "用户输入文字"
	case activitylog.ActionUserInputCommand:
		return "用户输入命令"
	case activitylog.ActionAgentOutputText:
		return "Agent 输出文字"
	case activitylog.ActionAgentToolCall:
		return "Agent 调用工具"
	case activitylog.ActionSessionIdle:
		return "Session 等待输入"
	case activitylog.ActionSessionAborted:
		return "Session 被中断"
	case activitylog.ActionSessionDeleted:
		return "Session 被删除"
	case activitylog.ActionQueryStatus:
		return "Central 查询 Session 状态"
	case activitylog.ActionTimeoutNoActivity:
		return "发现 Session 超时无动作"
	case activitylog.ActionSubsessionRunning:
		return "发现 sub session running"
	case activitylog.ActionSubsessionFinished:
		return "发现 sub session finished"
	case activitylog.ActionSendReminding:
		return "Central 向 Session 发送提醒请求"
	case activitylog.ActionSendRemindingMax:
		return "Central 向 Session 发送提醒请求（达到最大次数）"
	case activitylog.ActionSendAbort:
		return "Central 向 Session 发送终止请求"
	case activitylog.ActionRemindReceipt:
		return "Central 收到 Bridge 提醒执行回执"
	case activitylog.ActionAbortReceipt:
		return "Central 收到 Bridge 终止执行回执"
	case activitylog.ActionServingBridgeClaimed:
		return "专属 Bridge 认领会话"
	case activitylog.ActionServingBridgeSwitched:
		return "专属 Bridge 切换会话"
	case activitylog.ActionServingBridgeDisconnect:
		return "专属 Bridge 断联"
	case activitylog.ActionServingBridgeGraceStarted:
		return "专属 Bridge 断联防抖开始"
	case activitylog.ActionServingBridgeReconnect:
		return "专属 Bridge 重连"
	case activitylog.ActionServingBridgeGraceExpired:
		return "专属 Bridge 断联防抖过期"
	case activitylog.ActionServingBridgeStaleDetected:
		return "专属 Bridge 观测失活"
	case activitylog.ActionServingBridgeStaleTakeover:
		return "专属 Bridge 接管会话"
	case activitylog.ActionServingBridgeEventReplayed:
		return "专属 Bridge 回放事件"
	case activitylog.ActionServingBridgeCommandRouted:
		return "专属 Bridge 命令路由"
	case activitylog.ActionServingBridgeRouteFailed:
		return "专属 Bridge 命令路由失败"
	case activitylog.ActionServingBridgeHookClaimed:
		return "专属 Bridge 钩子认领会话"
	case activitylog.ActionServingBridgeHookRejected:
		return "专属 Bridge 钩子认领被拒"
	default:
		return action
	}
}

func sessionTestResult(result string) string {
	switch result {
	case activitylog.ResultNone:
		return "--"
	case activitylog.ResultSuccess:
		return "成功"
	case activitylog.ResultFailure:
		return "失败"
	case activitylog.ResultTimeout:
		return "超时"
	case activitylog.ResultNotFound:
		return "找不到"
	default:
		return result
	}
}

func sessionTestState(snapshot activitylog.Snapshot) string {
	if snapshot.State == "reminding" && snapshot.ReminderLimit > 0 {
		return "reminding " + strconv.Itoa(snapshot.ReminderCount) + "/" + strconv.Itoa(snapshot.ReminderLimit)
	}
	return snapshot.State
}
