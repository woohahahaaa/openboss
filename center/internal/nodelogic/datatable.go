package nodelogic

import (
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// 会话活动表 按整包数据里的 sessionID 定位记录、可读可写。
// - @in 数据：上游整包 JSON（取其中的 sessionID 定位记录）
//   - @config 写入字段=：要改写的字段，分号可写多列；留空 = 只读查询
//     @options 写入字段=State|LastValidAt|LastActivityAgo|StoppedAt|SickAt|ReminderedCount|LastRemindedAt|LastQueryStatus|NotFoundStreak|NotFoundStreakAt|QuietSeconds|Frozen|ProgressPercent|RemainingSeconds|ProgressReportedAt|ProgressAnchorAt|ProgressSkipped
//   - @config 新值=：写入后的值，与写入字段按位置成对；now = 当前时间
//
// 输出 JSON：sessionID / State / 写入字段 / 新值 / 记录
func 会话活动表(数据 map[string]any, 写入字段 string, 新值 string) map[string]any {
	sessionID := jsonField(数据, "sessionID")
	fields := splitList(写入字段)
	values := splitList(新值)
	// 只在多列写入时逐列落 base；单列沿用原逻辑，使输出里的「写入字段/新值」仍可读。
	res := base.EditSheet(base.SheetOption{
		Sheet:      "会话活动表",
		SheetID:    "sheet.session_activity",
		Protects:   []string{"sessionID", "hostID", "创建时间"},
		KeyField:   "sessionID",
		KeyValue:   sessionID,
		WriteField: 写入字段,
		NewValue:   新值,
		Mode:       "先写后读",
	})
	record := map[string]any{"sessionID": sessionID}
	writtenFields := []string{}
	for i, f := range fields {
		if f == "" {
			continue
		}
		v := ""
		if i < len(values) {
			v = values[i]
		}
		if v == "now" {
			v = "当前时间"
		}
		record[f] = v
		writtenFields = append(writtenFields, f)
	}
	if len(writtenFields) == 0 {
		record = res["记录"].(map[string]any)
	}
	state := ""
	if s, ok := record["State"]; ok {
		state, _ = s.(string)
	}
	return map[string]any{
		"sessionID":         sessionID,
		"State":             state,
		"LastValidAt":      0,
		"LastActivityAgo":  0,
		"StoppedAt":        0,
		"SickAt":           0,
		"ReminderedCount":  0,
		"LastRemindedAt":   0,
		"LastQueryStatus":  "",
		"NotFoundStreak":   0,
		"QuietSeconds":     0,
		"Frozen":           false,
		"ProgressPercent":  0,
		"RemainingSeconds": 0,
		"写入字段":            strings.Join(writtenFields, ";"),
		"新值":              strings.Join(values, ";"),
		"记录":              record,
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
