package nodelogic

import (
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// Session Activity Sheet 按整包数据里的匹配字段定位记录、可读可写。
// @name Session Activity Sheet
// - @in 数据：上游整包 JSON（含匹配字段对应的键）
//   - @config 匹配字段=sessionID;agent;host：定位记录的字段名，分号分隔
//     多个则 AND 全等匹配（值从数据包取，agent/host 兼容 agentID/hostID 拼法）；
//     留空字段 = 通配
//   - @config 写入字段=：要改写的字段，分号可写多列；留空 = 只读查询
//     @options 写入字段=State|StateColor|LastValidAt|LastActivityAgo|StoppedAt|SickAt|ReminderedCount|LastRemindedAt|LastQueryStatus|NotFoundStreak|NotFoundStreakAt|QuietSeconds|Frozen|ProgressPercent|RemainingSeconds|ProgressReportedAt|ProgressAnchorAt|ProgressSkipped
//   - @config 新值=：写入后的值，与写入字段按位置成对；now = 当前时间；
//     留空 = 用「常量值」输入口连入的值
//
// 输出 JSON：sessionID / State / statusColor / 写入字段 / 新值 / 记录
func SessionActivitySheet(数据 map[string]any, 匹配字段 string, 写入字段 string, 新值 string, 常量值 string) map[string]any {
	locate, sessionID := locateFrom(数据, 匹配字段)
	res := base.EditSheet(base.SheetOption{
		Sheet:         "会话活动表",
		SheetID:       "sheet.session_activity",
		Protects:      []string{"sessionID", "hostID", "创建时间"},
		KeyField:      "sessionID",
		KeyValue:      sessionID,
		Locate:        locate,
		WriteField:    写入字段,
		NewValue:      新值,
		ConstantValue: 常量值,
		Mode:          "先写后读",
	})
	record, _ := res["记录"].(map[string]any)
	if record == nil {
		record = map[string]any{"sessionID": sessionID}
	}
	state := ""
	if s, ok := record["State"]; ok {
		state, _ = s.(string)
	}
	// StateColor 是表里的独立字段：画布写节点显式写入，UI 色块直接读它。
	// 输出直接用字段值，不做 State 推导（字段是否被写入完全由画布决定）。
	color := ""
	if c, ok := record["StateColor"]; ok {
		color, _ = c.(string)
	}
	// 输出 = 真实记录快照（大写驼峰字段名，与画布配置/条件分流判断字段一致），
	// 下游节点按字段名直接取值；不存在时字段值为零值，由条件分流走"其他"。
	out := map[string]any{
		"sessionID":   sessionID,
		"State":       state,
		"StateColor": color,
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
// 默认匹配字段 = sessionID;agent;host（三键全等定位一条记录）。
// 数据包键名以 EYE 活动帧为准：sessionID / agent / host；面板也可配置
// agentID / hostID 等旧拼写。取值时按规范键优先、别名兜底（agent 与
// agentID 同槽、host 与 hostID 同槽），避免配置拼法与数据包键名不一致时
// 取到空值而退化成通配。仅当配置里包含某个 id 时才写入 Locate，避免把
// "未配置的维度"锁死成空串匹配。
func locateFrom(数据 map[string]any, 匹配字段 string) (map[string]string, string) {
	fields := splitList(匹配字段)
	if len(fields) == 0 {
		fields = []string{"sessionID", "agent", "host"}
	}
	locate := map[string]string{}
	var sessionID string
	// keyOf 返回规范键取值：给定主键与别名，数据包可能只带其中一个。
	keyOf := func(primary, alias string) string {
		if v := jsonField(数据, primary); v != "" {
			return v
		}
		return jsonField(数据, alias)
	}
	for _, f := range fields {
		switch f {
		case "sessionID":
			v := jsonField(数据, "sessionID")
			sessionID = v
			locate["sessionID"] = v
		case "agentID", "agent":
			locate["agentID"] = keyOf("agent", "agentID")
		case "hostID", "host":
			locate["hostID"] = keyOf("host", "hostID")
		default:
			// 其他字段不参与三键定位（面板只暴露 sessionID/agent/host）。
		}
	}
	return locate, sessionID
}
