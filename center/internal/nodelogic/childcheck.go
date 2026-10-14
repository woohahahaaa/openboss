package nodelogic

import (
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// ChildCheck：统计这条会话的直接 child 里，有多少个「状态命中给定清单」。
// 节点只负责数数、不做是非判断——下游接一个条件判断（如 数量 > 0）去分流，
// 判断口径随时可调。
//
// 直接 child 的发现口径：按包内 sessionID 在活动表里找 parentSessionID 命中的
// 行（agent/host 已给定时按身份三键过滤，缺省从该会话自己的记录补全）；表里
// 找不到孩子（或没有表）时退回包内 childSessionIDs（Session Sheet 读取输出
// 的字段，也是旧 ChildCheck 画布的给法）。旧的 SubsessionCheck /
// Subsession Check 节点与这里同义——两个节点类型已合并成这一个。
//
// 状态清单与比对字段都是节点配置（也可「暴露到父级」到所在编组面板上，整组
// 共用一份口径）：清单留空 = 零命中——节点不再自带硬编码回落清单，判断口径
// 完全由画布决定；比对字段默认走状态字段 State。
//
// 输出 JSON：count / childCount / matched / hasActive / sessionID / agent / host / 上游原字段
//
//	count = 状态命中清单的 child 个数；childCount = 直接 child 总数；matched = 命中的 child ID 列表；
//	hasActive = count > 0；sessionID / agent / host = 身份三键原样带出（供下游写表定位）
//
//	@ui {
//	  "name": "Subsession Check",
//	  "description": "ChildCheck：统计这条会话的直接 child 里，有多少个「状态命中给定清单」。节点只负责数数、不做是非判断——下游接一个条件判断（如 数量 > 0）去分流，判断口径随时可调。直接 child 的发现口径：按包内 sessionID 在活动表里找 parentSessionID 命中的行（agent/host 已给定时按身份三键过滤，缺省从该会话自己的记录补全）；表里找不到孩子（或没有表）时退回包内 childSessionIDs（Session Sheet 读取输出的字段，也是旧 ChildCheck 画布的给法）。旧的 SubsessionCheck / Subsession Check 节点与这里同义——两个节点类型已合并成这一个。状态清单与比对字段都是节点配置（也可「暴露到父级」到所在编组面板上，整组共用一份口径）：清单留空 = 零命中——节点不再自带硬编码回落清单，判断口径完全由画布决定；比对字段默认走状态字段 State。",
//	  "params": [
//	    {"name":"data","type":"map[string]any","hasDefault":false,"defaultText":"","role":"in","help":"上游整包 JSON（含 sessionID；身份三键 agent/host 可省）"},
//	    {"name":"states","type":"string","hasDefault":true,"defaultText":"active;waiting","role":"config","help":"要比对的状态清单（分号分隔多候选，任一命中即算）；留空 = 零命中"},
//	    {"name":"field","type":"string","hasDefault":true,"defaultText":"State","role":"config","help":"子会话记录里比对的字段名（支持点路径）"}
//	  ],
//	  "layout": [
//	    [{"key":"data","component":"port","label":"上游数据","dir":"in"}],
//	    [{"key":"states","component":"text","label":"状态清单","placeholder":"分号分隔多候选，任一命中即算；留空 = 零命中","default":"active;waiting"}],
//	    [{"key":"field","component":"text","label":"比对字段","placeholder":"子会话记录里的字段名（支持点路径）","default":"State"}],
//	    [{"key":"out","component":"output","label":"计数结果","type":"JSON"}]
//	  ],
//	  "promote": ["states"]
//	}
func ChildCheck(data map[string]any, states string, field string) map[string]any {
	if strings.TrimSpace(field) == "" {
		field = "State"
	}
	// 清单是画布数据：留空 = 零命中（没有硬编码回落清单——不配置就不匹配）。
	wanted := splitList(states)
	sessionID := jsonField(data, "sessionID")
	agent, host := pktAgent(data), pktHost(data)
	sh := base.Sheet()
	if sh != nil && sessionID != "" {
		if n, ok := sh.Find(sessionID); ok && n != nil {
			// 身份三键缺省从记录补全：过滤只认「两边都有值且不一致」。
			if agent == "" {
				agent = n.Agent
			}
			if host == "" {
				host = n.HostID
			}
		}
	}
	// 优先活动表发现（Subsession Check 的口径）；表里没有孩子时退回包内清单
	// （旧 ChildCheck 的给法，覆盖「只有包、没有表」的画布）。
	ids := subsessionCheck(sh, sessionID, agent, host)
	if len(ids) == 0 {
		ids = childIDList(data)
	}
	hit := []any{}
	for _, id := range ids {
		if childStateHits(id, field, wanted) {
			hit = append(hit, id)
		}
	}
	out := map[string]any{}
	for k, v := range data {
		out[k] = v
	}
	out["count"] = len(hit)
	out["childCount"] = len(ids)
	out["matched"] = hit
	out["hasActive"] = len(hit) > 0
	out["sessionID"] = sessionID
	out["agent"] = agent
	out["host"] = host
	return out
}

// childIDList 取包内 childSessionIDs 数组（Session Sheet 读取输出字段）；
// 缺失/为空时返回空清单。
func childIDList(data map[string]any) []string {
	var ids []string
	for _, it := range fieldItems(data, "childSessionIDs") {
		if s := toStr(it); s != "" {
			ids = append(ids, s)
		}
	}
	return ids
}

// childStateHits 判断一个 child 会话的指定字段值是否命中状态清单（任一即命中）。
func childStateHits(id, field string, wanted []string) bool {
	r := base.ActiveRuntime()
	if r == nil || r.Sheet == nil {
		return false
	}
	n, ok := r.Sheet.Find(id)
	if !ok || n == nil {
		return false
	}
	return nodeFieldHits(n, field, wanted)
}

// nodeFieldHits 判断一条会话记录的指定字段值是否命中状态清单（任一即命中）。
func nodeFieldHits(n *sheet.Node, field string, wanted []string) bool {
	if n == nil {
		return false
	}
	snap := base.SnapshotNode(n)
	v := toStr(snap[field])
	// 未知字段：退化为直接读节点自身的状态（State）。
	if _, exists := snap[field]; !exists {
		v = n.State
	}
	for _, w := range wanted {
		if v == w {
			return true
		}
	}
	return false
}
