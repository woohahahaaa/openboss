package nodelogic

import "github.com/woohahahaaa/wogo/center/internal/nodelogic/base"

// SubsessionCheck：按 host + agent + parentSessionID 在整张会话活动表里找
// 直接子会话，统计其中仍活跃的个数（按生命周期类别 active/waiting，不看状态名）。
// @name Subsession Check
//   - @in data：上游整包 JSON（身份三键 sessionID / agent / host；缺 agent/host
//     时按 sessionID 从活动表补全）
//
// 输出 JSON：count / hasActive / sessionID / agent / host（身份三键原样带出，
// 供下游写表定位）
func SubsessionCheck(data map[string]any) map[string]any {
	sessionID := jsonField(data, "sessionID")
	agent := pktAgent(data)
	host := pktHost(data)
	sh := base.Sheet()
	if sh != nil && sessionID != "" {
		if n, ok := sh.Find(sessionID); ok && n != nil {
			if agent == "" {
				agent = n.Agent
			}
			if host == "" {
				host = n.HostID
			}
		}
	}
	count := 0
	if sh != nil && sessionID != "" {
		for _, n := range sh.All() {
			if n == nil || n.SessionID == "" || n.ParentSessionID != sessionID {
				continue
			}
			if agent != "" && n.Agent != "" && n.Agent != agent {
				continue
			}
			if host != "" && n.HostID != "" && n.HostID != host {
				continue
			}
			// 用生命周期分类（active/waiting）而不是状态名判断：状态名由画布
			// 定义，改名不改行为。
			if n.IsLiveChild() {
				count++
			}
		}
	}
	// 上游原字段透传（供「否」分支继续走既有逻辑），再叠加判断结果与身份三键。
	out := map[string]any{}
	for k, v := range data {
		out[k] = v
	}
	out["count"] = count
	out["hasActive"] = count > 0
	out["sessionID"] = sessionID
	out["agent"] = agent
	out["host"] = host
	return out
}

// ClearProgress：把一条会话的 4 个进度字段全部清零（stop / 100% / 0 秒的
// 收尾动作）。数据包原样透传，供下游子会话判断继续使用。
// @name Clear Progress
// - @in data：上游整包 JSON（取 sessionID 定位会话）
//
// 输出 JSON：上游原字段 + cleared
func ClearProgress(data map[string]any) map[string]any {
	out := map[string]any{}
	for k, v := range data {
		out[k] = v
	}
	cleared := false
	if sh := base.Sheet(); sh != nil {
		cleared = sh.ClearProgress(jsonField(data, "sessionID"))
	}
	out["cleared"] = cleared
	return out
}
