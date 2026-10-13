package nodelogic

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// SessionSheet：读取 / 写入 / 删除 记录，操作由 op 配置显式选择；旧画布
// 未配置「操作」（空串）时沿用「写入字段是否留空」判断读写。
// 写入值统一从「写入值」输入口来（连常量、值类型 json）：命中与新建用同一份；
// 新建时再合并「新建补充」口（仅新建写入）与定位字段的身份值。
// 读取有 outputMode 两选：first = 按 readFields 逐列输出单条字段值（旧行为）；
// all = 按 filterField+filterValues 筛出全部命中记录，输出固定为数组（每元素 =
// 记录字段快照 JSON，形状不可自定义）。
//
// 输出 JSON：读/写 = sessionID / State / StateColor / writtenFields / newValue / record；删除 = action / sessionID / success / detail；
// 读取（outputMode=all）= items（每元素 = 命中记录的字段快照 JSON）/ count（形状固定，不可自定义）
//
//	@ui {
//	  "name": "Session Sheet",
//	  "description": "SessionSheet：读取 / 写入 / 删除 记录，操作由 op 配置显式选择；旧画布未配置「操作」（空串）时沿用「写入字段是否留空」判断读写。写入值统一从「写入值」输入口来（连常量、值类型 json）：命中与新建用同一份；新建时再合并「新建补充」口（仅新建写入）与定位字段的身份值。读取有 outputMode 两选：first = 按 readFields 逐列输出单条字段值（旧行为）；all = 按 filterField+filterValues 筛出全部命中记录，输出固定为数组（每元素 = 记录字段快照 JSON，形状不可自定义）。",
//	  "params": [
//	    {"name":"data","type":"map[string]any","hasDefault":false,"defaultText":"","role":"in","help":"上游整包 JSON（含 matchFields 对应的键）"},
//	    {"name":"matchFields","type":"string","hasDefault":true,"defaultText":"sessionID;agent;host","role":"config","help":"定位字段，分号分隔多键 AND 全等（agent/host 兼容 agentID/hostID 拼法；其他字段按「记录 sessionID == 包内该字段值」定位，支持点路径，如 item.sessionID），空 = 通配"},
//	    {"name":"op","type":"string","hasDefault":true,"defaultText":"read","role":"config","help":"read=只读查询 / write=按写入值改写 / delete=按定位条件删整条记录（未命中跳过）","enum":["read","write","delete"]},
//	    {"name":"writeFields","type":"string","hasDefault":false,"defaultText":"","role":"config","help":"旧画布逐字段配置：要改写的字段，分号可写多列；留空 = 只读查询","enum":["State","StateColor","SessionName","Model","Project","ParentSessionID","LastValidAt","EndAt","Freezing","ReminderedCount","LastRemindedAt","RemindFailedCount","NotFoundStreak","NotFoundStreakAt","PollErrorStreak","PollErrorStreakAt","QuietSeconds","ProgressPercent","RemainingSeconds","ProgressReportedAt","ProgressRemindedAt","EyeID"]},
//	    {"name":"newValues","type":"string","hasDefault":false,"defaultText":"","role":"config","help":"旧画布逐字段配置：写入后的值，与 writeFields 按位置成对"},
//	    {"name":"createIfMissing","type":"bool","hasDefault":true,"defaultText":"false","role":"config","help":"定位不到记录时按 sessionID/agentType/hostID 新建一条；写入值照常生效，留空 = 只建不改"},
//	    {"name":"createValues","type":"string","hasDefault":false,"defaultText":"","role":"in","help":"仅新建时额外写入的字段（JSON 对象：字段名 → 值；now/+1/-1 照旧）；与写入值重复时写入值优先"},
//	    {"name":"writeValues","type":"string","hasDefault":false,"defaultText":"","role":"in","help":"写入值（JSON 对象：字段名 → 值；null = 清空该字段；now = 当前时间；+1 = 自增；-1 = 自减；{字段} = 取上游数据包的值，支持点路径）。命中与新建共用"}
//	  ],
//	  "parts": [
//	    {"kind":"sheet-filter","title":"筛选字段","params":["matchFields"]},
//	    {"kind":"sheet-mode","title":"操作模式","params":["op"]},
//	    {"kind":"sheet-read-fields","title":"读取字段"},
//	    {"kind":"sheet-write","title":"写入值","params":["writeValues","writeFields","newValues"]},
//	    {"kind":"sheet-create","title":"无记录则新建","params":["createIfMissing","createValues"]}
//	  ],
//	  "layout": [
//	    [{"key":"data","component":"port","label":"上游数据","dir":"in"}],
//	    [{"key":"op","component":"dropdown","label":"操作","options":["read","write","delete"],"default":"read"}],
//	    [{"key":"matchFields","component":"text","label":"定位字段","placeholder":"sessionID;agent;host","default":"sessionID;agent;host"}],
//	    [{"key":"writeValues","component":"port","label":"写入值","dir":"in"}],
//	    [{"key":"writeFields","component":"text","label":"写入字段（旧画布）","placeholder":"分号分隔多列；留空 = 只读"}],
//	    [{"key":"newValues","component":"text","label":"写入值（旧画布）","placeholder":"与写入字段按位置成对"}],
//	    [{"key":"createIfMissing","component":"switch","label":"定位不到就新建","default":false}],
//	    [{"key":"createValues","component":"port","label":"新建补充","dir":"in","showIf":{"key":"createIfMissing","equals":"true"}}],
//	    [{"key":"out","component":"output","label":"结果","type":"JSON"}]
//	  ]
//	}
func SessionSheet(data map[string]any, matchFields string, op string, writeFields string, newValues string, createIfMissing bool, createValues string, writeValues string) map[string]any {
	locate, sessionID := locateFrom(data, matchFields)
	if op == "delete" {
		return deleteSessionRecord(locate, sessionID)
	}
	// 写入值口（新模型）：连了常量（json）就用它——字段名 → 值；解析失败按
	// 「不写」处理，不回退旧配置（避免旧值意外复活）。未连（空串）= 旧画布
	// 继续走 writeFields/newValues 逐字段配置。
	var writeMap map[string]string
	if raw := strings.TrimSpace(writeValues); raw != "" {
		writeMap = map[string]string{}
		var m map[string]any
		if err := json.Unmarshal([]byte(raw), &m); err != nil {
			base.ReportToDebugConsole("", sessionID, "node_sheet_write",
				fmt.Sprintf("写入值 JSON 解析失败：%v", err))
		} else {
			for k, v := range m {
				if v == nil {
					// 显式 null：清空该字段（base.NullValue 标记）。
					writeMap[k] = base.NullValue
					continue
				}
				writeMap[k] = toStr(v)
			}
		}
	}
	if op == "read" {
		// 显式只读：忽略遗留的写入字段，保证本节点不写库。
		writeFields = ""
		writeMap = nil
	}
	// 操作=写入 或 旧画布未存「操作」（空串）：写入与否仍由「写入字段是否留空」决定。
	res := base.EditSheet(base.SheetOption{
		Sheet:           "SessionSheet",
		SheetID:         "sheet.session_activity",
		Protects:        []string{"sessionID", "hostID", "CreatedAt"},
		KeyField:        "sessionID",
		KeyValue:        sessionID,
		Locate:          locate,
		WriteField:      writeFields,
		NewValue:        newValues,
		WriteValues:     writeMap,
		Mode:            "writeThenRead",
		CreateIfMissing: createIfMissing,
		CreateValues:    createValues,
		Data:            data,
		ParentSessionID: jsonField(data, "parentSessionID"),
		Agent:           pktAgent(data),
		HostID:          pktHost(data),
	})
	// 调试上报用的字段/值清单：JSON 模型按写入值的键值对展示（键排序稳定）。
	reportFields, reportValues := writeFields, newValues
	if writeMap != nil {
		keys := make([]string, 0, len(writeMap))
		for k := range writeMap {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		vals := make([]string, 0, len(keys))
		for _, k := range keys {
			vals = append(vals, writeMap[k])
		}
		reportFields, reportValues = strings.Join(keys, ";"), strings.Join(vals, ";")
	}
	// 写表是画布自己的决策（不发 wire 帧）：命中且真写了列才上报，console
	// 才能观察「哪个画布把哪条记录改成了什么」。
	written, _ := res["written"].(bool)
	if written {
		base.ReportToDebugConsole("", sessionID, "node_sheet_write",
			fmt.Sprintf("写入 %s = %s", reportFields, reportValues))
	}
	if created, _ := res["created"].(bool); created {
		base.ReportToDebugConsole("", sessionID, "node_sheet_create",
			fmt.Sprintf("新建记录：sessionID=%s（写入字段 %s）", sessionID, reportFields))
	}
	record, _ := res["record"].(map[string]any)
	if record == nil {
		record = map[string]any{"sessionID": sessionID}
	}
	// 只读：输出真实记录快照（大写驼峰字段名，与画布配置/条件分流判断字段一致），
	// 下游节点按字段名直接取值；不存在时字段值为零值，由条件分流走"其他"。
	// 上游整包先透传（parentSessionID / eventType 等事件字段要能穿过多级读节点
	// 到达后面的写/建行节点）；记录里的非空字段再覆盖同名键——空记录不擦掉
	// 上游才有值的事件字段（如 parentSessionID）。
	if op == "read" {
		out := map[string]any{}
		for k, v := range data {
			out[k] = v
		}
		for k, v := range record {
			if isEmptySheetValue(v) {
				continue
			}
			out[k] = v
		}
		out["sessionID"] = sessionID
		out["writtenFields"] = writeFields
		out["newValue"] = newValues
		out["record"] = record
		// State/StateColor 是分流的主字段：记录没有值时必须为空，
		// 不能留上游旧值。
		if v, ok := record["State"]; ok && !isEmptySheetValue(v) {
			out["State"] = v
		} else {
			delete(out, "State")
		}
		if v, ok := record["StateColor"]; ok && !isEmptySheetValue(v) {
			out["StateColor"] = v
		} else {
			delete(out, "StateColor")
		}
		return out
	}
	// 写入分支：输出 = 上游整包 + 动作执行结果（success/created/sessionID 等）。
	// 透传上游字段让链路上的后续节点（如 boss 工具）继续取得到 eventType/minutes；
	// 结果键覆盖同名上游键。需要写入后的字段值时，画布上再补一个「读取」节点。
	created, _ := res["created"].(bool)
	out := map[string]any{}
	for k, v := range data {
		out[k] = v
	}
	out["success"] = written
	out["created"] = created
	out["sessionID"] = sessionID
	out["agent"] = sheetRecordAgent(data, record)
	out["hostID"] = sheetRecordHost(data, record)
	return out
}

// isEmptySheetValue 报告快照字段是否为空值（nil/空串/空数组）：读节点透传
// 上游时，记录里的空值不覆盖上游同名键——否则 parentSessionID/agentType 这类
// 「上游才有值」的事件字段会被空记录擦掉。
func isEmptySheetValue(v any) bool {
	switch x := v.(type) {
	case nil:
		return true
	case string:
		return x == ""
	case []string:
		return len(x) == 0
	case []any:
		return len(x) == 0
	}
	return false
}

// sheetRecordAgent/Host 取写入/删除节点的身份字段：优先数据包，其次记录快照。
func sheetRecordAgent(data map[string]any, record map[string]any) string {
	if v := pktAgent(data); v != "" {
		return v
	}
	if v := jsonField(record, "agentType"); v != "" {
		return v
	}
	return jsonField(record, "agent")
}

func sheetRecordHost(data map[string]any, record map[string]any) string {
	if v := pktHost(data); v != "" {
		return v
	}
	if v := jsonField(record, "hostID"); v != "" {
		return v
	}
	return jsonField(record, "host")
}

// sessionSheetQueryAll：「读取（outputMode=all）」分支——按筛选字段行（matchFields）
// 用数据包里的字段值筛出全部命中记录，输出就是记录快照数组本身（形状固定）。
// 每行语义：数据包里该字段的值（分号多选任一命中）与记录同名字段全等；包内该
// 字段为空/缺失 = 该行通配；多行 AND。旧画布兼容：filterField/filterValues
// （外接口 in:filterValues 优先，其次节点配置值）非空时再按旧规则追加一层筛选。
func sessionSheetQueryAll(packet map[string]any, matchFields string, externalValue string, filterField string, filterValues string) []any {
	fields := splitList(matchFields)
	legacyField := strings.TrimSpace(filterField)
	legacyVals := splitList(externalValue)
	if len(legacyVals) == 0 {
		legacyVals = splitList(filterValues)
	}
	// 旧画布默认：只给值不给字段 = 按 State 筛。
	if legacyField == "" && len(legacyVals) > 0 {
		legacyField = "State"
	}
	all := base.QuerySheet("", "")
	out := []any{}
	for _, it := range all {
		snap, _ := it.(map[string]any)
		if snap == nil {
			continue
		}
		if !matchPacketFields(snap, packet, fields) {
			continue
		}
		if legacyField != "" && len(legacyVals) > 0 {
			hit := false
			got := jsonField(snap, legacyField)
			for _, w := range legacyVals {
				if got == w {
					hit = true
					break
				}
			}
			if !hit {
				continue
			}
		}
		out = append(out, snap)
	}
	return out
}

// matchPacketFields 逐字段比对数据包与记录快照：包内该字段的值（分号多选任一
// 命中）须与记录同名字段全等；包内空/缺 = 该行通配。支持点路径。
func matchPacketFields(snap, packet map[string]any, fields []string) bool {
	for _, f := range fields {
		want := splitList(jsonField(packet, f))
		if len(want) == 0 {
			continue
		}
		got := jsonField(snap, f)
		hit := false
		for _, w := range want {
			if got == w {
				hit = true
				break
			}
		}
		if !hit {
			return false
		}
	}
	return true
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

// locateFrom 从上游数据包按 matchFields 配置构造复合定位条件。
// 默认 matchFields = sessionID;agent;host（三键全等定位一条记录）。
// 数据包键名以 EYE 活动帧为准：sessionID / agent / host；面板也可配置
// agentID / hostID 等旧拼写。取值时按规范键优先、别名兜底（agent 与
// agentID 同槽、host 与 hostID 同槽），避免配置拼法与数据包键名不一致时
// 取到空值而退化成通配。仅当配置里包含某个 id 时才写入 Locate，避免把
// "未配置的维度"锁死成空串匹配。
func locateFrom(data map[string]any, matchFields string) (map[string]string, string) {
	fields := splitList(matchFields)
	if len(fields) == 0 {
		fields = []string{"sessionID", "agent", "host"}
	}
	locate := map[string]string{}
	var sessionID string
	// keyOf 返回规范键取值：给定主键与别名，数据包可能只带其中一个。
	keyOf := func(primary, alias string) string {
		if v := jsonField(data, primary); v != "" {
			return v
		}
		return jsonField(data, alias)
	}
	for _, f := range fields {
		switch f {
		case "sessionID":
			v := jsonField(data, "sessionID")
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
			if v := jsonField(data, f); v != "" {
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
		// 删除记录是画布自己的决策（activitylog 不进 debug console）——节点
		// 直接上报，console 才有这一行。
		base.ReportToDebugConsole("", target, "node_sheet_delete", detail)
	}
	return map[string]any{
		"success":   target != "",
		"sessionID": target,
		"agent":     locate["agentID"],
		"hostID":    locate["hostID"],
	}
}
