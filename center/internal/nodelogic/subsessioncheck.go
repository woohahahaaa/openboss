package nodelogic

import (
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// subsessionCheck 在整张会话活动表里按 parentSessionID 找一条会话的直接子会话
// ID：命中该父会话的行都算，agent/host 非空时按身份三键过滤（有一侧为空则不
// 过滤）。这是旧「SubsessionCheck / Subsession Check」节点的发现口径——该节点
// 类型已并入 Child Check（见 childcheck.go），这里只剩内部实现，不再是面板上
// 可摆放的节点类型。
func subsessionCheck(sh *sheet.Sheet, sessionID, agent, host string) []string {
	if sh == nil || sessionID == "" {
		return nil
	}
	var ids []string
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
		ids = append(ids, n.SessionID)
	}
	return ids
}

// ClearProgress：把一条会话的 4 个进度字段全部清零（stop / 100% / 0 秒的
// 收尾动作）。数据包原样透传，供下游子会话判断继续使用。
//
// 输出 JSON：上游原字段 + cleared
//
//	@ui {
//	  "name": "Clear Progress",
//	  "description": "ClearProgress：把一条会话的 4 个进度字段全部清零（stop / 100% / 0 秒的收尾动作）。数据包原样透传，供下游子会话判断继续使用。",
//	  "params": [
//	    {"name":"data","type":"map[string]any","hasDefault":false,"defaultText":"","role":"in","help":"上游整包 JSON（取 sessionID 定位会话）"}
//	  ],
//	  "layout": [
//	    [{"key":"data","component":"port","label":"上游数据","dir":"in"}],
//	    [{"key":"out","component":"output","label":"结果","type":"JSON"}]
//	  ]
//	}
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
