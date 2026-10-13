package app

import (
	"encoding/json"
	"strconv"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
)

type EventLog = activitylog.Log
type EventEntry = activitylog.Entry
type ActivityRecord = activitylog.Record
type ActivitySnapshot = activitylog.Snapshot

type sessionTestLogEntry struct {
	ID         int64                      `json:"id"`
	TS         int64                      `json:"ts"`
	Origin     string                     `json:"origin"`
	Action     string                     `json:"action"`
	Detail     string                     `json:"detail,omitempty"`
	Result     string                     `json:"result"`
	State      string                     `json:"state"`
	StateColor string                     `json:"stateColor,omitempty"`
	PairedEye  map[string]json.RawMessage `json:"pairedEye,omitempty"`
}

const (
	ActivityOriginSession          = activitylog.OriginSession
	ActivityOriginCenter           = activitylog.OriginCenter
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
			ID:         entry.ID,
			TS:         entry.Timestamp,
			Origin:     sessionTestOrigin(entry.Origin),
			Action:     sessionTestAction(entry.Action),
			Result:     sessionTestResult(entry.Result),
			State:      sessionTestState(entry.Snapshot),
			StateColor: entry.Snapshot.StateColor,
			PairedEye:  projectPairedEye(entry.PairedEye),
		})
	}
	return projected
}

func projectPairedEye(pairedEye activitylog.PairedEyeSnapshot) map[string]json.RawMessage {
	if pairedEye == (activitylog.PairedEyeSnapshot{}) {
		return nil
	}
	raw, err := json.Marshal(pairedEye)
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
	case activitylog.OriginCenter:
		return "Center"
	default:
		return origin
	}
}

func sessionTestAction(action string) string {
	switch action {
	case activitylog.ActionSystemInformation:
		return "Session 系统信息"
	case activitylog.ActionSessionActive:
		return "Session 活跃"
	case activitylog.ActionSessionInfo:
		return "Session 信息更新"
	case activitylog.ActionSessionStopped:
		return "Session 停止"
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
		return "Center 查询 Session 状态"
	case activitylog.ActionTimeoutNoActivity:
		return "发现 Session 超时无动作"
	case activitylog.ActionSubsessionWorking:
		return "发现 sub session working"
	case activitylog.ActionSubsessionFinished:
		return "发现 sub session finished"
	case activitylog.ActionSendReminding:
		return "Center 向 Session 发送提醒请求"
	case activitylog.ActionSendRemindingMax:
		return "Center 向 Session 发送提醒请求（达到最大次数）"
	case activitylog.ActionSendAbort:
		return "Center 向 Session 发送终止请求"
	case activitylog.ActionRemindReceipt:
		return "Center 收到 Eye 提醒执行回执"
	case activitylog.ActionAbortReceipt:
		return "Center 收到 Eye 终止执行回执"
	case activitylog.ActionPairedEyeClaimed:
		return "专属 Eye 认领会话"
	case activitylog.ActionPairedEyeUnpaired:
		return "专属 Eye 解除配对"
	case activitylog.ActionPairedEyeSwitched:
		return "专属 Eye 切换会话"
	case activitylog.ActionPairedEyeDisconnect:
		return "专属 Eye 断联"
	case activitylog.ActionPairedEyeGraceStarted:
		return "专属 Eye 断联防抖开始"
	case activitylog.ActionPairedEyeReconnect:
		return "专属 Eye 重连"
	case activitylog.ActionPairedEyeGraceExpired:
		return "专属 Eye 断联防抖过期"
	case activitylog.ActionPairedEyeStaleDetected:
		return "专属 Eye 观测失活"
	case activitylog.ActionPairedEyeStaleTakeover:
		return "专属 Eye 接管会话"
	case activitylog.ActionPairedEyeEventReplayed:
		return "专属 Eye 回放事件"
	case activitylog.ActionPairedEyeCommandRouted:
		return "专属 Eye 命令路由"
	case activitylog.ActionPairedEyeRouteFailed:
		return "专属 Eye 命令路由失败"
	case activitylog.ActionPairedEyeHookClaimed:
		return "专属 Eye 钩子认领会话"
	case activitylog.ActionPairedEyeHookRejected:
		return "专属 Eye 钩子认领被拒"
	case activitylog.ActionFrameReceived:
		return "收到原始入站帧"
	default:
		return action
	}
}

func sessionTestResult(result string) string {
	switch result {
	case "", activitylog.ResultNone:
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
	// The reminding pseudo-state is produced by activitylog.SnapshotFromNode;
	// read the shared constant so a change there cannot silently drop the
	// count format here.
	if snapshot.State == activitylog.SnapshotStateReminding && snapshot.ReminderLimit > 0 {
		return activitylog.SnapshotStateReminding + " " + strconv.Itoa(snapshot.ReminderCount) + "/" + strconv.Itoa(snapshot.ReminderLimit)
	}
	return snapshot.State
}
