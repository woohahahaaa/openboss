package nodelogic

import (
	"fmt"
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// Session Sheet：读取 / 写入 / 删除 记录，操作由「操作」配置显式选择；旧画布
// 未配置「操作」（空串）时沿用「写入字段是否留空」判断读写。
// 读取有「输出模式」两选：命中第一条 = 按「读取字段」逐列输出单条字段值（旧行为）；
// 命中所有 = 按「筛选字段+筛选值」筛出全部命中记录，输出固定为数组（每元素 =
// 记录字段快照 JSON，形状不可自定义）。
// @name Session Sheet
// - @in 数据：上游整包 JSON（含匹配字段对应的键）
//   - @config 操作=读取：读取=只读查询 / 写入=按「写入字段」逐列改写 / 删除=按定位条件删整条记录（未命中跳过）
//     @options 操作=读取|写入|删除
//   - @config 匹配字段=sessionID;agent;host：定位字段，分号分隔多键 AND 全等（agent/host 兼容 agentID/hostID 拼法；其他字段按「记录 sessionID == 包内该字段值」定位，支持点路径，如 项.sessionID），空 = 通配
//   - @config 写入字段=：要改写的字段，分号可写多列；留空 = 只读查询
//     @options 写入字段=State|StateColor|LastValidAt|EndAt|ReminderedCount|LastRemindedAt|NotFoundStreak|NotFoundStreakAt|QuietSeconds|Frozen|ProgressPercent|RemainingSeconds|ProgressReportedAt|ProgressAnchorAt|ProgressSkipped|ProgressPaused
//   - @config 新值=：写入后的值，与写入字段按位置成对；now = 当前时间；留空 = 不写该字段
//
// 输出 JSON：读/写 = sessionID / State / StateColor / writtenFields / newValue / record；删除 = action / sessionID / success / detail；
// 读取（命中所有）= items（每元素 = 命中记录的字段快照 JSON）/ count（形状固定，不可自定义）
func SessionSheet(数据 map[string]any, 匹配字段 string, 操作 string, 写入字段 string, 新值 string) map[string]any {
	locate, sessionID := locateFrom(数据, 匹配字段)
	if 操作 == "删除" {
		return deleteSessionRecord(locate, sessionID)
	}
	if 操作 == "读取" {
		// 显式只读：忽略遗留的写入字段，保证本节点不写库。
		写入字段 = ""
	}
	// 操作=写入 或 旧画布未存「操作」（空串）：写入与否仍由「写入字段是否留空」决定。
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
	record, _ := res["record"].(map[string]any)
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
		"sessionID":  sessionID,
		"State":      state,
		"StateColor": color,
		"writtenFields":       写入字段,
		"newValue":         新值,
		"record":         record,
	}
	for k, v := range record {
		if _, dup := out[k]; !dup {
			out[k] = v
		}
	}
	return out
}

// SessionSheet筛选：「读取（命中所有）」分支——按字段值筛出全部命中记录，输出
// 形状固定（数组 + 计数，不可自定义）。筛选值优先取外接输入口（in:筛选值，连
// 常量节点，分号多选），口上没有再用节点配置值；两者皆空 = 筛出全部记录。
func sessionSheetQueryAll(外接值 string, 筛选字段 string, 筛选值 string) map[string]any {
	if strings.TrimSpace(筛选字段) == "" {
		筛选字段 = "State"
	}
	v := strings.TrimSpace(外接值)
	if v == "" {
		v = 筛选值
	}
	return base.QuerySheet("会话活动表", "sheet.session_activity", 筛选字段, v)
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
			// 其他字段：按「记录的 sessionID == 数据包该字段的值」定位，支持
			// 点路径（如 项.sessionID：逐个处理逐项包里的会话 ID）。字段缺失
			// 或为空时不参与定位，避免退化成通配。
			if v := jsonField(数据, f); v != "" {
				sessionID = v
				locate["sessionID"] = v
			}
		}
	}
	return locate, sessionID
}

// deleteSessionRecord 是 Session Sheet 的删除分支：按定位条件找记录，命中
// 才删（删除会话 + 动作日志），未命中跳过。函数名小写开头，扫描器不收录，
// 删除不再是独立节点。
func deleteSessionRecord(locate map[string]string, sessionID string) map[string]any {
	target := sessionID
	if r := base.ActiveRuntime(); r != nil && len(locate) > 0 && r.Sheet != nil {
		if n, found := r.Sheet.FindWhere(locate["hostID"], locate["agentID"], locate["sessionID"]); found {
			target = n.SessionID
		} else {
			target = ""
		}
	}
	detail := fmt.Sprintf("从活动表删除 %s 的记录", target)
	if target == "" && base.ActiveRuntime() != nil {
		detail = fmt.Sprintf("从活动表删除 %s 的记录（未命中，跳过）", sessionID)
	}
	if r := base.ActiveRuntime(); r != nil && target != "" {
		if r.RemoveSession != nil {
			r.RemoveSession(target)
		}
		if r.Log != nil {
			r.Log(target, activitylog.ActionSessionDeleted, detail)
		}
	}
	return map[string]any{
		"action":        "从会话活动表中删除记录",
		"sessionID": target,
		"success":        true,
		"detail":        detail,
	}
}
