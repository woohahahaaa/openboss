package nodelogic

import (
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// 会话活动表 按整包数据里的匹配字段定位记录、可读可写。
// - @in 数据：上游整包 JSON（含匹配字段对应的键）
//   - @config 匹配字段=sessionID;agentID;hostID：定位记录的字段名，分号分隔
//     多个则 AND 全等匹配（值从数据包取）；留空字段 = 通配
//   - @config 写入字段=：要改写的字段，分号可写多列；留空 = 只读查询
//     @options 写入字段=State|状态颜色|LastValidAt|LastActivityAgo|StoppedAt|SickAt|ReminderedCount|LastRemindedAt|LastQueryStatus|NotFoundStreak|NotFoundStreakAt|QuietSeconds|Frozen|ProgressPercent|RemainingSeconds|ProgressReportedAt|ProgressAnchorAt|ProgressSkipped
//   - @config 新值=：写入后的值，与写入字段按位置成对；now = 当前时间
//
// 输出 JSON：sessionID / State / 状态颜色 / 写入字段 / 新值 / 记录
func 会话活动表(数据 map[string]any, 匹配字段 string, 写入字段 string, 新值 string) map[string]any {
	locate, sessionID := locateFrom(数据, 匹配字段)
	res := base.EditSheet(base.SheetOption{
		Sheet:      "会话活动表",
		SheetID:    "sheet.session_activity",
		Protects:   []string{"sessionID", "hostID", "创建时间"},
		KeyField:   "sessionID",
		KeyValue:   sessionID,
		Locate:     locate,
		WriteField: 写入字段,
		NewValue:   新值,
		Mode:       "先写后读",
	})
	record, _ := res["记录"].(map[string]any)
	if record == nil {
		record = map[string]any{"sessionID": sessionID}
	}
	state := ""
	if s, ok := record["State"]; ok {
		state, _ = s.(string)
	}
	// 输出 = 真实记录快照（大写驼峰字段名，与画布配置/条件分流判断字段一致），
	// 下游节点按字段名直接取值；不存在时字段值为零值，由条件分流走"其他"。
	out := map[string]any{
		"sessionID": sessionID,
		"State":     state,
		"状态颜色":      statusColor(state),
		"写入字段":      写入字段,
		"新值":        新值,
		"记录":        record,
	}
	for k, v := range record {
		if _, dup := out[k]; !dup {
			out[k] = v
		}
	}
	return out
}

// statusColor 把状态名映射为语义色（与前端节点色块约定一致）。
func statusColor(state string) string {
	switch state {
	case "running", "subsession_running":
		return "green"
	case "stopped", "remind_failed", "remind_exhausted":
		return "orange"
	case "sick", "reminding":
		return "red"
	case "error", "deleted", "archived", "stuck", "idle", "":
		return "gray"
	default:
		return "gray"
	}
}

// splitList 按分号切分，去空白、丢空项。
func splitList(raw string) []string {
	var out []string
	for _, p := range strings.Split(raw, ";") {
		p = strings.TrimSpace(p)
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

// locateFrom 从上游数据包按匹配字段配置构造复合定位条件。
// 默认匹配字段 = sessionID;agentID;hostID（三 ids 全等定位一条记录）；
// 数据包里缺少的键以空串占位（通配）。仅当配置里包含某个 id 时才写入
// Locate，避免把"未配置的维度"锁死成空串匹配。
func locateFrom(数据 map[string]any, 匹配字段 string) (map[string]string, string) {
	fields := splitList(匹配字段)
	if len(fields) == 0 {
		fields = []string{"sessionID", "agentID", "hostID"}
	}
	locate := map[string]string{}
	var sessionID string
	for _, f := range fields {
		v := jsonField(数据, f)
		switch f {
		case "sessionID":
			sessionID = v
			locate["sessionID"] = v
		case "agentID", "agent":
			locate["agentID"] = v
		case "hostID", "host":
			locate["hostID"] = v
		default:
			// 其他字段不参与三键定位（面板只暴露三个 id）。
		}
	}
	return locate, sessionID
}
