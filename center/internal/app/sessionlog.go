package app

// sessionlog.go — the unified session log: a filtered, semantically
// translated read of the debug log (see _Design Doc/debug-console-and-
// session-log.md). Every session-related fact lives in the debug log; the
// session detail view selects the rows for one sessionID and renders each
// debug event through the translate tables below. Events that belong to no
// session (heartbeat/register/connection lifecycle) are excluded here.

import (
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/debuglog"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// sessionLogLimit mirrors the old per-session in-memory budget: the session
// log view shows the newest 200 events.
const sessionLogLimit = 200

// sessionLogEntries builds the session-log rows for one session from the
// debug log: filter by sessionID, keep the newest sessionLogLimit events,
// and translate each into the semantic entry shape (oldest first, matching
// the UI poll contract).
func sessionLogEntries(dl *debuglog.Log, sh *sheet.Sheet, sessionID string, reminderLimit int) []sessionTestLogEntry {
	liveState := sessionLogState(sh, sessionID, reminderLimit)
	liveColor := sessionLogColor(sh, sessionID)
	newest := dl.ListFiltered(debuglog.Filter{SessionID: sessionID}, 0)
	if len(newest) > sessionLogLimit {
		newest = newest[:sessionLogLimit]
	}
	entries := make([]sessionTestLogEntry, 0, len(newest))
	for i := len(newest) - 1; i >= 0; i-- {
		if entry, ok := sessionLogEntryFromDebug(newest[i], liveState, liveColor); ok {
			entries = append(entries, entry)
		}
	}
	return entries
}

// sessionLogColor 从实时表节点取 stateColor 兜底值（无值默认空，前端渲成白色）。
func sessionLogColor(sh *sheet.Sheet, sessionID string) string {
	if node, ok := sh.Find(sessionID); ok {
		return node.StateColor
	}
	return ""
}

// sessionLogState renders the entry-state column from the live sheet node —
// the same state the activity sheet shows. Historical per-entry snapshots are
// not retained in the unified log (v1 simplification, documented).
//
// A session that is no longer on the sheet has no state value: return "" and
// let the view show its neutral placeholder. Inventing a state name here (the
// old deleted-state fallback) would fabricate lifecycle vocabulary the canvas
// may have renamed away.
func sessionLogState(sh *sheet.Sheet, sessionID string, reminderLimit int) string {
	node, ok := sh.Find(sessionID)
	if !ok {
		return ""
	}
	return sessionTestState(activitylog.SnapshotFromNode(node, reminderLimit))
}

// sessionLogEntryFromDebug translates one debug event into the semantic
// session-log row via the translate tables. ok=false when the event belongs
// to no session view. The entry's state column prefers the state snapshot
// captured with the event; events recorded without one (older records, or
// capture sites with no sheet access) fall back to liveState.
func sessionLogEntryFromDebug(e debuglog.DebugEvent, liveState, liveColor string) (sessionTestLogEntry, bool) {
	origin, action, ok := sessionLogAction(e)
	if !ok {
		return sessionTestLogEntry{}, false
	}
	state := e.State
	if state == "" {
		state = liveState
	}
	return sessionTestLogEntry{
		ID:     e.ID,
		TS:     e.TS,
		Origin: origin,
		Action: action,
		// 现有 debug 事件已算好的语义描述（如 "用户命令：boss 5"），透传
		// 给前端供 subFunction 面板区分 boss 与其他命令/工具。
		Detail:     e.Detail,
		Result:     sessionTestResult(e.Result),
		State:      state,
		StateColor: liveColor,
	}, true
}

// sessionLogAction is the 语义转发表: debug event (kind/type/event) → the
// (origin, action label) pair shown in the session log. 会话日志动作列文案
// 保持原有中文语义；type → label 映射改用新的统一信封 type 名。
func sessionLogAction(e debuglog.DebugEvent) (origin, action string, ok bool) {
	switch e.Kind {
	case debuglog.KindFrame:
		switch e.Type {
		case debuglog.TypeUserTextInput:
			return "Session", "用户输入文字", true
		case debuglog.TypeUserCommand:
			return "Session", "用户输入命令", true
		case debuglog.TypeAgentTextOutput:
			return "Session", "Agent 输出文字", true
		case debuglog.TypeAgentToolCall:
			return "Session", "Agent 调用工具", true
		case debuglog.TypeSessionAbort:
			return "Session", "Session 被中断", true
		case debuglog.TypeSessionIdle:
			return "Session", "Session 等待输入", true
		case debuglog.TypeSessionDeleted:
			return "Session", "Session 被删除", true
		case debuglog.TypeSessionInfo:
			return "Session", "会话信息更新", true
		case debuglog.TypeToolBoss:
			return "Session", "调用工具 boss", true
		case debuglog.TypeToolBossStop:
			return "Session", "调用工具 boss_stop", true
		case debuglog.TypeToolBossProgress:
			return "Session", "调用工具 boss_progress", true
		case debuglog.TypeAck:
			return "Session", "回执确认", true
		case debuglog.TypeError:
			return "Session", "错误上报", true
		case debuglog.TypeDebugInfo:
			return "Session", "调试说明", true
		// Connection-level frames carry no session and never appear in the
		// filter; excluded explicitly so a mis-attributed sessionID can't
		// leak connection noise into the session view.
		case debuglog.TypeFrameHeartbeat, debuglog.TypeFrameRegister, debuglog.TypeFrameUnregister,
			debuglog.TypeConnOpen, debuglog.TypeConnClosed, debuglog.TypeVersionGate, debuglog.TypeGateDenial:
			return "", "", false
		}
		// Unmapped frames (e.g. capability error frames echoed by eyes) show
		// up raw rather than being silently dropped.
		if e.Event != "" {
			return "Session", "收到原始入站帧：" + e.Event, true
		}
	case debuglog.KindCommand:
		switch e.Type {
		case debuglog.TypeCmdAbort:
			return "Center", "Center 向 Session 发送终止请求", true
		case debuglog.TypeCmdSendMessage:
			return "Center", "Center 向 Session 发送消息", true
		case debuglog.TypeCmdOCSessionGet:
			return "Center", "Center 读取会话信息", true
		}
	case debuglog.KindResult:
		switch {
		case e.Event == "send.abort" && e.Result == debuglog.ResultSuccess:
			return "Center", "Center 收到 Eye 终止执行回执", true
		case e.Event == "send.message" && e.Result == debuglog.ResultSuccess:
			return "Center", "Center 收到 Eye 提醒执行回执", true
		case e.Type == debuglog.TypeResultError:
			// 不支持类失败单独命名，用明确的 unsupported 一词标出"该 Agent
			// 不支持此命令"，与普通执行失败区分。判定用错误帧的 code 段
			// （capability.unsupported），不能只看整条 detail 是否含
			// unsupported——普通 capability.error 的 message 里也可能提到
			// unsupported（试过但失败 ≠ 不支持）。
			if strings.Contains(e.Detail, "capability.unsupported") {
				return "Center", "Eye 不支持该命令（unsupported）", true
			}
			return "Center", "Center 命令执行失败", true
		case e.Type == debuglog.TypeResultTimeout:
			return "Center", "Center 命令执行超时", true
		case e.Type == debuglog.TypeResultNotFound:
			return "Center", "Center 命令找不到会话", true
		case e.Type == debuglog.TypeResultSkipped:
			return "Center", "Center 命令被跳过", true
		case e.Type == debuglog.TypeResultOk:
			return "Center", "Center 命令执行成功", true
		}
	case debuglog.KindWatchdog:
		switch e.Type {
		case debuglog.TypeWatchdogPoll:
			return "Center", "Center 查询 Session 状态", true
		case debuglog.TypeWatchdogEnqueue:
			return "Center", "进入提醒队列", true
		case debuglog.TypeWatchdogEvict:
			return "Center", "超时移除会话", true
		case debuglog.TypeWatchdogRemind:
			switch e.Event {
			case "remind_sent":
				return "Center", "Center 向 Session 发送提醒请求", true
			case "remind_maxed":
				return "Center", "提醒达上限，停止提醒", true
			case "remind_aborted":
				return "Center", "Center 向 Session 发送终止请求", true
			case "remind_send_failed":
				return "Center", "提醒发送失败", true
			case "remind_skip":
				// Detail carries the skip reason ("全局监控已关闭" /
				// "会话未在运行（当前状态 stopped）" / "已达最大提醒次数（10）");
				// surface it in the action column so the log states WHY the
				// reminder never went out.
				if e.Detail != "" {
					return "Center", "提醒跳过：" + e.Detail, true
				}
				return "Center", "提醒跳过", true
			case debuglog.DecisionRemindFailed:
				return "Center", "提醒多次失败，标记异常", true
			}
		case debuglog.TypeWatchdogProgress:
			return "Center", "进度提醒已发送", true
		case debuglog.TypeWatchdogError:
			// "error" is the real Center error decision; any other kind that
			// lands here is unmapped vocabulary (a new node action, or a
			// decision key renamed upstream). Surface the raw kind verbatim
			// instead of mislabelling it as a generic error — the debug
			// console falls back to the raw event string the same way.
			if e.Event != "" && e.Event != "error" {
				return "Center", e.Event, true
			}
			return "Center", "错误", true
		case debuglog.TypeSubsessionWorking:
			return "Center", "发现 sub session working", true
		case debuglog.TypeSubsessionFinished:
			return "Center", "发现 sub session finished", true
		case debuglog.TypeAutoStopped:
			return "Center", "任务进度 100%：自动停止会话", true
		case debuglog.TypeTimeoutNoActivity:
			return "Center", "发现 Session 超时无动作", true
		case debuglog.TypeActivityReset:
			// Detail carries the pre-reset elapsed time ("无输出时间：2分13秒
			// →0秒（用户输入文字）"); surface it verbatim in the action column
			// so the session log states exactly what got reset.
			if e.Detail != "" {
				return "Center", e.Detail, true
			}
			return "Center", "无输出时间清零", true
		case debuglog.TypePairedEye:
			return "Center", pairedEyeLabel(e.Event), true
		}
	}
	if e.Type != "" {
		// Unknown closed-set types still surface raw (never silently dropped).
		return "Center", e.Type, true
	}
	return "", "", false
}

// pairedEyeLabel maps the activitylog ActionPairedEye* strings (carried in the
// watchdog event's Event field) to the session-log action labels.
func pairedEyeLabel(action string) string {
	switch action {
	case activitylog.ActionPairedEyeClaimed:
		return "专属 Eye 认领会话"
	case activitylog.ActionPairedEyeSwitched:
		return "专属 Eye 切换会话"
	case activitylog.ActionPairedEyeUnpaired:
		return "专属 Eye 解除配对"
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
	default:
		return "专属 Eye 配对事件"
	}
}
