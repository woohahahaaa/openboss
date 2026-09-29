package nodelogic

import (
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// ChildCheck：统计这条会话的直接 child 里，有多少个「状态命中给定清单」。
// 节点只负责数数、不做是非判断——下游接一个条件判断（如 数量 > 0）去分流，
// 判断口径随时可调。child 列表优先取上游包的 childSessionIDs（Session Sheet
// 读取输出的字段）；缺失时按包内 sessionID 查活动表取直接孩子。
// @name Child Check
// - @in data：上游整包 JSON（Session Sheet 读取输出，或含 sessionID）
// - @in states：要比对的状态清单，连常量节点给出（分号多选，如 working;subsession_working）；空 = 用默认 working;subsession_working
//   - @config field=State：子会话记录里比对的字段名（支持点路径）
//
// 输出 JSON：count / childCount / matched / 上游原字段
//
//	count = 状态命中清单的 child 个数；childCount = 直接 child 总数；matched = 命中的 child ID 列表
func ChildCheck(data map[string]any, states string, field string) map[string]any {
	if strings.TrimSpace(field) == "" {
		field = "State"
	}
	wanted := splitList(states)
	if len(wanted) == 0 {
		wanted = []string{"working", "subsession_working"}
	}
	ids := childIDList(data)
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
	return out
}

// childIDList 取直接 child 会话 ID：包内 childSessionIDs 数组优先，缺失时
// 回退活动表（按 sessionID 取活树直接孩子）。
func childIDList(data map[string]any) []string {
	var ids []string
	for _, it := range fieldItems(data, "childSessionIDs") {
		if s := toStr(it); s != "" {
			ids = append(ids, s)
		}
	}
	if len(ids) > 0 {
		return ids
	}
	if r := base.ActiveRuntime(); r != nil && r.Sheet != nil {
		if n, ok := r.Sheet.Find(jsonField(data, "sessionID")); ok {
			for _, c := range n.Children {
				if c != nil && c.SessionID != "" {
					ids = append(ids, c.SessionID)
				}
			}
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
