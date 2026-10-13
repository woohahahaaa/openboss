package nodelogic

import (
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// SubsessionCheck：按 host + agent + parentSessionID 在整张会话活动表里找
// 直接子会话，统计其中「比对字段命中状态清单」的个数（清单与比对字段都是
// 节点配置，留空 = 零命中）。
// @name Subsession Check
//   - @in data：上游整包 JSON（身份三键 sessionID / agent / host；缺 agent/host
//     时按 sessionID 从活动表补全）
//   - @config states=working;subsession_working：要比对的状态清单（分号分隔多候选，任一命中即算）；留空 = 零命中
//   - @config field=State：子会话记录里比对的字段名（支持点路径）
//
// 输出 JSON：count / hasActive / sessionID / agent / host（身份三键原样带出，
// 供下游写表定位）
func SubsessionCheck(data map[string]any, states string, field string) map[string]any {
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
	if strings.TrimSpace(field) == "" {
		field = "State"
	}
	wanted := splitList(states)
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
			// 状态清单与比对字段都是画布数据：节点只数命中数，改名不改代码。
			if nodeFieldHits(n, field, wanted) {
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
