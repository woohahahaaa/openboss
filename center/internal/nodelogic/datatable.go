package nodelogic

import "github.com/woohahahaaa/wogo/center/internal/nodelogic/base"

// 会话活动表 按会话ID定位记录、可读可写，是系统唯一的数据表子组件。
// 写入字段留空 = 只读查询：输出 State 及常用监控字段，供「状态分流 / 条件分流」取用；
// 写入字段选中 = 改写该字段，执行顺序固定「先写后读」。本阶段不接真实数据源（未迁移）。
// - @in 会话ID：身份键——按哪个会话定位记录
//   - @config 写入字段=：要改写的字段；留空 = 只读查询
//     @options 写入字段=状态|LastValidAt|LastActivityAgo|StoppedAt|SickAt|ReminderedCount|LastRemindedAt|LastQueryStatus|NotFoundStreak|NotFoundStreakAt|QuietSeconds|Frozen|ProgressPercent|RemainingSeconds|error|deleted|archived
//   - @config 新值=：写入后的值；配合「写入字段」使用
//
// 输出 JSON：会话ID / 状态 / 写入字段 / 新值 / 记录
func 会话活动表(会话ID string, 写入字段 string, 新值 string) map[string]any {
	res := base.EditSheet(base.SheetOption{
		Sheet:      "会话活动表",
		SheetID:    "sheet.session_activity",
		Protects:   []string{"会话ID", "hostID", "创建时间"},
		KeyField:   "会话ID",
		KeyValue:   会话ID,
		WriteField: 写入字段,
		NewValue:   新值,
		Mode:       "先写后读",
	})
	// 只读查询时，把当前状态与常用字段一并输出，供下游判断节点读取。
	state := ""
	if rec, ok := res["记录"].(map[string]any); ok {
		if s, ok := rec["状态"]; ok {
			state, _ = s.(string)
		}
	}
	// 占位字段值（运行期由真实数据源填充）；当前只保证 key 存在。
	return map[string]any{
		"会话ID":            会话ID,
		"状态":              state,
		"LastValidAt":     0,
		"LastActivityAgo": 0,
		"StoppedAt":       0,
		"SickAt":          0,
		"ReminderedCount": 0,
		"LastRemindedAt":  0,
		"LastQueryStatus": "",
		"NotFoundStreak":  0,
		"QuietSeconds":    0,
		"Frozen":          false,
		"写入字段":            res["写入字段"],
		"新值":              res["新值"],
		"记录":              res["记录"],
	}
}
