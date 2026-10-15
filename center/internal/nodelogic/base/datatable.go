// Package base is the hidden foundation of the node system: the data-sheet
// engine (this file), the canvas execution engine (engine.go) and the
// process-wide runtime wiring (runtime.go).
//
// System rule: a base component (a file named "_..." or ".", or the base/
// folder itself) is never scanned into the node panel — it exists only as
// code for subcomponents to build on. The visible data-table nodes (e.g.
// Session Sheet) wrap this engine and pass in just their own table
// name, ID and the protected fields.
package base

import (
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/config"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// sheetRef is the real Session Sheet the data-table family edits.
// app.go binds it once at startup (SetSheet); without a binding EditSheet
// keeps the pre-migration stub shape so the node panel still renders.
var sheetRef = struct {
	mu sync.RWMutex
	sh *sheet.Sheet
}{}

func SetSheet(sh *sheet.Sheet) {
	sheetRef.mu.Lock()
	defer sheetRef.mu.Unlock()
	sheetRef.sh = sh
}

// Sheet returns the bound real sheet (nil in node-panel-only contexts).
func Sheet() *sheet.Sheet {
	sheetRef.mu.RLock()
	defer sheetRef.mu.RUnlock()
	return sheetRef.sh
}

// SheetOption is the minimal information needed to edit any sheet:
// which table, how to locate the record, what to write, and what must stay
// locked. Subcomponents fill these once; they never reimplement the flow.
type SheetOption struct {
	Sheet    string            // 表名（由子组件固定，如"SessionSheet"）
	SheetID  string            // 组件的唯一 ID（如 sheet.session_activity）
	Protects []string          // 不可编辑字段：这些字段被锁定，节点流程改不动
	KeyField string            // 身份键字段：按哪个字段定位记录（如"sessionID"）
	KeyValue string            // 身份键的值：定位到哪一条记录
	Locate   map[string]string // 复合定位条件：字段名 → 匹配值（如 hostID/agentID/sessionID）。
	// 非空时优先于 KeyField/KeyValue，条件间 AND；值为空串的键 = 通配。
	WriteField string // 要改写的字段名；为空 = 只读查询
	NewValue   string // 改写后的新值
	// WriteValues 是结构化写入值（字段名 → 原始值，宏 now/+1/-1/{字段} 照旧）：
	// 新版画布的「写入值」输入口（JSON 对象）。非 nil 时优先于 WriteField/
	// NewValue（旧画布的逐字段配置）；空 map = 连了口但没给字段（不写）。
	WriteValues map[string]string
	// Data 是上游数据包：NewValue 里 {字段} 形式的引用从这里取值（支持点
	// 路径，如 {item.title}）。引用在按分号拆列之后逐个解析，所以取到的值
	// 里含分号也不会串列。字段缺失 = 空串 → 该列跳过不写。
	Data map[string]any
	// ConstantValue 是该节点连入的常量值：新值某项留空时用它（如静默阈值
	// 由常量节点给出），仍为空则跳过该字段不写。
	ConstantValue string // 连入的常量节点值
	Mode          string // readOnly / writeThenRead（默认"writeThenRead"）
	// CreateIfMissing：定位不到记录时新建一条。身份取 Locate 的
	// sessionID/agentID/hostID（Agent/HostID 非空时优先，供 matchFields 只配
	// sessionID 的节点也带上完整身份）；ParentSessionID 非空时按直接父挂链；
	// CreateValues 是新建时额外写入的字段（JSON 对象，列名 → 值）。
	// 只建不改：WriteField 留空时，命中的已有记录一个字段都不动。
	CreateIfMissing bool
	CreateValues    string
	ParentSessionID string
	Agent           string
	HostID          string
}

// fieldSetters maps the query/write field names (same keys the canvas
// config uses) onto the real sheet.Node fields. Values are plain strings
// from the canvas; last value survives the "+1"/"-1" delta and the "now" macro.
var fieldSetters = map[string]func(n *sheet.Node, v string) bool{
	"State":             strPtrSetter(func(n *sheet.Node) *string { return &n.State }),
	"StateColor":        hexColorSetter(func(n *sheet.Node) *string { return &n.StateColor }),
	"LastValidAt":       i64Setter(func(n *sheet.Node) *int64 { return &n.LastValidAt }),
	"EndAt":             i64Setter(func(n *sheet.Node) *int64 { return &n.EndAt }),
	"Freezing":          intSetter(func(n *sheet.Node) *int { return &n.Freezing }),
	"ReminderedCount":   intSetter(func(n *sheet.Node) *int { return &n.ReminderedCount }),
	"LastRemindedAt":    i64Setter(func(n *sheet.Node) *int64 { return &n.LastRemindedAt }),
	"NotFoundStreak":    intSetter(func(n *sheet.Node) *int { return &n.NotFoundStreak }),
	"NotFoundStreakAt":  i64Setter(func(n *sheet.Node) *int64 { return &n.NotFoundStreakAt }),
	"PollErrorStreak":   intSetter(func(n *sheet.Node) *int { return &n.PollErrorStreak }),
	"PollErrorStreakAt": i64Setter(func(n *sheet.Node) *int64 { return &n.PollErrorStreakAt }),
	"QuietSeconds":      intSetter(func(n *sheet.Node) *int { return &n.QuietSeconds }),
	// 会话事实字段：标题 / 模型 / 项目由节点流程按事件或查询结果刷新。
	"SessionName":       strPtrSetter(func(n *sheet.Node) *string { return &n.SessionName }),
	"Model":             strPtrSetter(func(n *sheet.Node) *string { return &n.Model }),
	"Project":           strPtrSetter(func(n *sheet.Node) *string { return &n.Project }),
	"ProjectName":       strPtrSetter(func(n *sheet.Node) *string { return &n.ProjectName }),
	"EyeID":             strPtrSetter(func(n *sheet.Node) *string { return &n.EyeID }),
	"RemindFailedCount": intSetter(func(n *sheet.Node) *int { return &n.RemindFailedCount }),
	// ParentSessionID 走 SetHierarchy：只改字段不重挂树会把 Children 写坏。
	// Sheet 未绑定时退回直改字段（面板预览/单测）。
	"ParentSessionID": func(n *sheet.Node, v string) bool {
		if n == nil {
			return false
		}
		v = strings.TrimSpace(v)
		if sh := Sheet(); sh != nil {
			sh.SetHierarchy(n.SessionID, v, 0)
			return true
		}
		n.ParentSessionID = v
		return true
	},
	"ProgressPercent":    piSetter(func(n *sheet.Node) **int { return &n.ProgressPercent }),
	"RemainingSeconds":   pi64Setter(func(n *sheet.Node) **int64 { return &n.RemainingSeconds }),
	"ProgressReportedAt": i64Setter(func(n *sheet.Node) *int64 { return &n.ProgressReportedAt }),
	"ProgressRemindedAt": i64Setter(func(n *sheet.Node) *int64 { return &n.ProgressRemindedAt }),
}

// NullValue 是写入值 JSON 里 null 的标记：把字段显式清空。解析层
// （nodelogic 的 SessionSheet）把 JSON null 映射成它，落到 fieldClearers；
// 空串仍然表示「不写」，两者不能混。
const NullValue = "\x00null"

// fieldClearers：显式 null 时字段的零值写法，与 fieldSetters 一一对应——
// 指针字段清成 nil（进度百分比/剩余秒数必须清 nil 而不是 0，否则会被
// 「remainingSeconds <= 0」这类规则当成已完成），值字段清成零值。
// ParentSessionID 不提供清空：它要重挂树，直接清字段会把层级写坏。
var fieldClearers = map[string]func(n *sheet.Node){
	"State":              func(n *sheet.Node) { n.State = "" },
	"StateColor":         func(n *sheet.Node) { n.StateColor = "" },
	"LastValidAt":        func(n *sheet.Node) { n.LastValidAt = 0 },
	"EndAt":              func(n *sheet.Node) { n.EndAt = 0 },
	"Freezing":           func(n *sheet.Node) { n.Freezing = 0 },
	"ReminderedCount":    func(n *sheet.Node) { n.ReminderedCount = 0 },
	"LastRemindedAt":     func(n *sheet.Node) { n.LastRemindedAt = 0 },
	"NotFoundStreak":     func(n *sheet.Node) { n.NotFoundStreak = 0 },
	"NotFoundStreakAt":   func(n *sheet.Node) { n.NotFoundStreakAt = 0 },
	"PollErrorStreak":    func(n *sheet.Node) { n.PollErrorStreak = 0 },
	"PollErrorStreakAt":  func(n *sheet.Node) { n.PollErrorStreakAt = 0 },
	"QuietSeconds":       func(n *sheet.Node) { n.QuietSeconds = 0 },
	"SessionName":        func(n *sheet.Node) { n.SessionName = "" },
	"Model":              func(n *sheet.Node) { n.Model = "" },
	"Project":            func(n *sheet.Node) { n.Project = "" },
	"ProjectName":        func(n *sheet.Node) { n.ProjectName = "" },
	"EyeID":              func(n *sheet.Node) { n.EyeID = "" },
	"RemindFailedCount":  func(n *sheet.Node) { n.RemindFailedCount = 0 },
	"ProgressPercent":    func(n *sheet.Node) { n.ProgressPercent = nil },
	"RemainingSeconds":   func(n *sheet.Node) { n.RemainingSeconds = nil },
	"ProgressReportedAt": func(n *sheet.Node) { n.ProgressReportedAt = 0 },
	"ProgressRemindedAt": func(n *sheet.Node) { n.ProgressRemindedAt = 0 },
}

func intSetter(f func(*sheet.Node) *int) func(*sheet.Node, string) bool {
	return func(n *sheet.Node, v string) bool {
		p := f(n)
		if p == nil {
			return false
		}
		if v == "+1" {
			*p = *p + 1
			return true
		}
		if v == "-1" {
			*p = *p - 1
			return true
		}
		i, err := strconv.Atoi(strings.TrimSpace(v))
		if err != nil {
			return false
		}
		*p = i
		return true
	}
}

func i64Setter(f func(*sheet.Node) *int64) func(*sheet.Node, string) bool {
	return func(n *sheet.Node, v string) bool {
		p := f(n)
		if p == nil {
			return false
		}
		if v == "+1" {
			*p = *p + 1
			return true
		}
		if v == "-1" {
			*p = *p - 1
			return true
		}
		i, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
		if err != nil {
			return false
		}
		*p = i
		return true
	}
}

// hexColorSetter accepts hex colour values only (#rgb/#rgba/#rrggbb/#rrggbbaa):
// stateColor stores a hex value, never a colour name like "green". A non-hex
// value is rejected, leaving the field untouched.
func hexColorSetter(f func(*sheet.Node) *string) func(*sheet.Node, string) bool {
	return func(n *sheet.Node, v string) bool {
		p := f(n)
		v = strings.TrimSpace(v)
		if p == nil || !isHexColor(v) {
			return false
		}
		*p = v
		return true
	}
}

func isHexColor(v string) bool {
	if len(v) < 4 || len(v) > 9 || v[0] != '#' {
		return false
	}
	switch len(v) {
	case 4, 5, 7, 9:
	default:
		return false
	}
	for _, c := range v[1:] {
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

func strPtrSetter(f func(*sheet.Node) *string) func(*sheet.Node, string) bool {
	return func(n *sheet.Node, v string) bool {
		p := f(n)
		if p == nil {
			return false
		}
		*p = v
		return true
	}
}

func piSetter(f func(*sheet.Node) **int) func(*sheet.Node, string) bool {
	return func(n *sheet.Node, v string) bool {
		i, err := strconv.Atoi(strings.TrimSpace(v))
		if err != nil {
			return false
		}
		x := i
		*f(n) = &x
		return true
	}
}

func pi64Setter(f func(*sheet.Node) **int64) func(*sheet.Node, string) bool {
	return func(n *sheet.Node, v string) bool {
		i, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
		if err != nil {
			return false
		}
		x := i
		*f(n) = &x
		return true
	}
}

// nowFn is overridable for tests so the derived elapsed fields
// （距上次提醒秒/终态已过秒）are deterministic under a fake clock.
var nowFn = time.Now

// SetNowFn overrides the derived-field clock (engine tests route it to the
// sheet's test clock). nil restores the real clock.
func SetNowFn(fn func() time.Time) {
	if fn == nil {
		nowFn = time.Now
	} else {
		nowFn = fn
	}
}

// NowFn returns the current derived-field clock.
func NowFn() time.Time { return nowFn() }

// progressRemindSec 是进度提醒的间隔秒数（配置 progressReportMin）。节点系统
// 持有的是装配时的配置快照（与 boss 分派捕获 cfg 同口径），app 在装配节点
// 网关时写入一次；未写入时用源码默认，画布测试 / 面板预览不因缺配置而空转。
var progressRemindSec atomic.Int64

// SetProgressRemindSec 设置进度提醒间隔（秒）；<=0 恢复源码默认。
func SetProgressRemindSec(sec int) {
	if sec <= 0 {
		progressRemindSec.Store(0)
		return
	}
	progressRemindSec.Store(int64(sec))
}

// ProgressRemindSec 返回当前进度提醒间隔（秒）。
func ProgressRemindSec() int64 {
	if sec := progressRemindSec.Load(); sec > 0 {
		return sec
	}
	return config.DefaultProgressReportRemindMin * 60
}

// SnapshotNode flattens one real sheet.Node into the uppercase-camel field map
// the canvas nodes and conditional splitters operate on.
func SnapshotNode(n *sheet.Node) map[string]any {
	if n == nil {
		return nil
	}
	out := map[string]any{
		"sessionID":          n.SessionID,
		"parentSessionID":    n.ParentSessionID,
		"agentType":          n.Agent,
		"hostID":             n.HostID,
		"updatedAt":          n.UpdatedAt,
		"SessionName":        n.SessionName,
		"Model":              n.Model,
		"Project":            n.Project,
		"ProjectName":        n.ProjectName,
		"EyeID":              n.EyeID,
		"State":              n.State,
		"StateColor":         n.StateColor,
		"LastValidAt":        n.LastValidAt,
		"EndAt":              n.EndAt,
		"Freezing":           n.Freezing,
		"ReminderedCount":    n.ReminderedCount,
		"RemindFailedCount":  n.RemindFailedCount,
		"LastRemindedAt":     n.LastRemindedAt,
		"NotFoundStreak":     n.NotFoundStreak,
		"NotFoundStreakAt":   n.NotFoundStreakAt,
		"PollErrorStreak":    n.PollErrorStreak,
		"PollErrorStreakAt":  n.PollErrorStreakAt,
		"QuietSeconds":       n.QuietSeconds,
		"ProgressReportedAt": n.ProgressReportedAt,
		"ProgressRemindedAt": n.ProgressRemindedAt,
	}
	if n.ProgressPercent != nil {
		out["ProgressPercent"] = *n.ProgressPercent
	} else {
		out["ProgressPercent"] = 0
	}
	if n.RemainingSeconds != nil {
		out["RemainingSeconds"] = *n.RemainingSeconds
	} else {
		out["RemainingSeconds"] = int64(0)
	}
	// 衍生字段：供画布条件分流做时间差门控（安静判定 / 提醒冷却 / 终态宽限）。
	// LastActivityAgo 是只读计算值（读取时由 LastValidAt 现算），sheet 上
	// 不再存储该字段。LastRemindedAt=0 表示从未提醒过 → 冷却视为早已过
	// （输出极大值，与硬编码 "LastRemindedAt == 0 || elapsed >= quiet" 的
	// 或语义一致）；终态宽限以 EndAt 为锚点，0 表示非终态。
	nowUnix := nowFn().Unix()
	ago := int64(0)
	if n.LastValidAt > 0 && nowUnix > n.LastValidAt {
		ago = nowUnix - n.LastValidAt
	}
	out["LastActivityAgo"] = ago
	sinceRemind := int64(1 << 30)
	if n.LastRemindedAt > 0 {
		sinceRemind = nowUnix - n.LastRemindedAt
	}
	out["sinceLastRemindSec"] = sinceRemind
	// 静默截止（quietDeadlineDue）与静默提醒到期（quietDue）：都按该行自己的
	// QuietSeconds 现算，画布的截止前置门（判断静默截止）与静默门
	// （判断静默达标）只认这两个字段——外接输入口的阈值在逐元素扫表里会被
	// 下一行的 Extract 覆盖，延迟入队的消费节点读到的是别的行的阈值（阈值
	// 串行缺陷）。活动时间满阈值 = 截止到点（quietDeadlineDue）；在截止之上
	// 再要求上次提醒的冷却也满阈值才算到期（quietDue）。阈值 <= 0（含从未
	// 写入的空值）是非法数据 → 两者恒 false，本轮不执行，等「判断静默未设」
	// 把默认值写进表后再判。
	q := int64(n.QuietSeconds)
	deadlineDue := q > 0 && ago >= q
	out["quietDeadlineDue"] = deadlineDue
	out["quietDue"] = deadlineDue && sinceRemind >= q
	out["sinceEndSec"] = 0
	if n.EndAt > 0 {
		out["sinceEndSec"] = nowUnix - n.EndAt
	}
	// 是主会话：没有父节点的 root 会话（进度提醒只针对主会话）。
	out["isRoot"] = n.Parent == nil
	// 距上次进度提醒秒（D 至今）：0 = 从未提醒（轮询入口负责初始化 C=N）。
	out["sinceProgressRemindSec"] = 0
	if n.ProgressRemindedAt > 0 && nowUnix > n.ProgressRemindedAt {
		out["sinceProgressRemindSec"] = nowUnix - n.ProgressRemindedAt
	}
	// 进度预计到期：已报剩余时间，且「汇报时刻 + 剩余秒数」已到；同时要求
	// 本次汇报之后还没发过提醒（D < A），否则过期后会每轮重复触发。
	out["progressEstimateDue"] = false
	if n.ProgressReportedAt > 0 && n.RemainingSeconds != nil &&
		n.ProgressReportedAt+*n.RemainingSeconds <= nowUnix &&
		n.ProgressRemindedAt < n.ProgressReportedAt {
		out["progressEstimateDue"] = true
	}
	// 进度提醒到期：距「上次汇报或上次提醒」中较晚者已满配置间隔
	// （progressRemindSec，默认 20 分钟）——汇报新鲜时从汇报起算（报告没过期
	// 就不打扰），提醒后按间隔重复（锚点随发送推进，不会每轮重发）；从未汇报
	// 的会话由画布的 remindUnset 分支先写锚点（D=now），同样按间隔心跳。
	out["progressRemindDue"] = false
	remindAnchor := n.ProgressReportedAt
	if n.ProgressRemindedAt > remindAnchor {
		remindAnchor = n.ProgressRemindedAt
	}
	if remindAnchor > 0 && nowUnix-remindAnchor >= ProgressRemindSec() {
		out["progressRemindDue"] = true
	}
	// 衍生字段：子会话 ID 数组（直接孩子）。活树指针是运行时事实源
	// （ensureLocked/detach 维护），ChildSessionID 只在持久化/快照时回填，
	// 运行中新建的关系上它还是空的——所以优先从 Children 派生，持久化
	// 字段兜底。分号串转数组，供「逐个处理」节点遍历；空 = 无子会话。
	var ids []string
	for _, c := range n.Children {
		if c != nil && c.SessionID != "" {
			ids = append(ids, c.SessionID)
		}
	}
	if len(ids) == 0 && n.ChildSessionID != "" {
		for _, p := range strings.Split(n.ChildSessionID, ";") {
			if p = strings.TrimSpace(p); p != "" {
				ids = append(ids, p)
			}
		}
	}
	if ids == nil {
		out["childSessionIDs"] = []string{}
	} else {
		out["childSessionIDs"] = ids
	}
	return out
}

// QuerySheet is 筛选数据表：filter every sheet record by one field's value
// (semicolon-separated multi-select, any-hit keeps the record; empty value
// keeps all). The output is the array of matched record snapshots itself —
// arrays flow as arrays, never wrapped in an items/count map.
func QuerySheet(field, values string) []any {
	sh := Sheet()
	var arr []any
	wanted := splitSemi(values)
	if sh != nil {
		for _, n := range sh.All() {
			if n == nil || n.SessionID == "" {
				continue
			}
			snap := SnapshotNode(n)
			if len(wanted) > 0 {
				v := anyToStr(snap[field])
				hit := false
				for _, w := range wanted {
					if v == w {
						hit = true
						break
					}
				}
				if !hit {
					continue
				}
			}
			arr = append(arr, snap)
		}
	}
	if arr == nil {
		arr = []any{}
	}
	return arr
}

// splitSemi 按分号切分，去空白、丢空项。
func splitSemi(raw string) []string {
	var out []string
	for _, p := range strings.Split(raw, ";") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// anyToStr 把快照字段值统一成字符串（int/float/bool 均容）。
func anyToStr(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case int:
		return strconv.Itoa(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case bool:
		return strconv.FormatBool(x)
	default:
		return ""
	}
}

// EditSheet is 编辑数据表：the real "locate → write (optional) → read back"
// flow against the Session Sheet. Macros now/+1 are resolved on
// write; a missing record still yields an empty snapshot (reads do not
// create nodes — activity creation is the trigger nodes' job). With
// CreateIfMissing the write may materialize the row itself: the three
// identity keys come from the locate conditions, the optional direct parent
// is attached, CreateValues fills the extra columns, and the normal write
// then proceeds on the new row.
func EditSheet(o SheetOption) map[string]any {
	mode := o.Mode
	if mode == "" {
		mode = "writeThenRead"
	}
	key := o.KeyValue
	if key == "" {
		key = o.Locate["sessionID"]
	}
	sh := Sheet()
	var n *sheet.Node
	if sh != nil {
		// 复合定位优先：hostID/agentID/sessionID 全等匹配（空值通配）。
		if len(o.Locate) > 0 {
			n, _ = sh.FindWhere(o.Locate["hostID"], o.Locate["agentID"], o.Locate["sessionID"])
		} else if o.KeyValue != "" {
			n, _ = sh.Find(o.KeyValue)
		}
	}
	created := false
	if n == nil && o.CreateIfMissing && sh != nil && key != "" {
		var ancestors []string
		if p := strings.TrimSpace(o.ParentSessionID); p != "" && p != key {
			ancestors = []string{p}
		}
		agent, hostID := strings.TrimSpace(o.Agent), strings.TrimSpace(o.HostID)
		if agent == "" {
			agent = o.Locate["agentID"]
		}
		if hostID == "" {
			hostID = o.Locate["hostID"]
		}
		n = sh.EnsureNodeForHost(agent, hostID, key, ancestors)
		if n != nil {
			created = true
			applyCreateValues(n, o.CreateValues)
		}
	}
	// Locate→write (macros resolved)→read-back as the possibly updated node.
	// 新版画布用结构化写入值（WriteValues，JSON 口）；旧画布走逐字段配置。
	writeActive := n != nil && (o.WriteField != "" || o.WriteValues != nil)
	if writeActive {
		if o.WriteValues != nil {
			fields := make([]string, 0, len(o.WriteValues))
			for f := range o.WriteValues {
				fields = append(fields, f)
			}
			sort.Strings(fields) // 键排序：写入顺序稳定，调试可读
			for _, f := range fields {
				applyWriteValue(n, f, o.WriteValues[f], o)
			}
		} else {
			fields := strings.Split(o.WriteField, ";")
			vals := strings.Split(o.NewValue, ";")
			for i, f := range fields {
				v := ""
				if i < len(vals) {
					v = vals[i]
				}
				applyWriteValue(n, strings.TrimSpace(f), strings.TrimSpace(v), o)
			}
		}
	}
	written := writeActive
	var record map[string]any
	if n != nil {
		record = SnapshotNode(n)
	} else {
		record = map[string]any{o.KeyField: key}
	}
	return map[string]any{
		"sheet":           o.Sheet,
		"sheetId":         o.SheetID,
		"mode":            mode,
		"located":         key,
		"protectedFields": o.Protects,
		"writtenFields":   o.WriteField,
		"newValue":        o.NewValue,
		"written":         written,
		"created":         created,
		"record":          record,
	}
}

// applyWriteValue 把一列写入落到记录上：解析 {字段} 引用（点路径）与 now 宏；
// 空值回退连入的常量（ConstantValue），仍为空 = 不写；保护列 / 未知列跳过。
// 值为原始字符串（引用展开结果不再 trim，保持旧行为）。
func applyWriteValue(n *sheet.Node, f, v string, o SheetOption) {
	f = strings.TrimSpace(f)
	if f == "" || n == nil {
		return
	}
	// 写入值 JSON 里的显式 null：清空该字段（空串 = 不写，两者语义不同）。
	// 保护列照旧跳过；未知列没有清空器 = 跳过。
	if v == NullValue {
		clr, ok := fieldClearers[f]
		if !ok {
			return
		}
		for _, pr := range o.Protects {
			if pr == f {
				return
			}
		}
		clr(n)
		return
	}
	v = strings.TrimSpace(v)
	if v != "" && strings.Contains(v, "{") {
		v = expandValueRefs(v, o.Data)
	}
	if v == "now" {
		v = strconv.FormatInt(time.Now().Unix(), 10)
	}
	if v == "" {
		v = strings.TrimSpace(o.ConstantValue)
		if v == "" {
			return
		}
	}
	setter, ok := fieldSetters[f]
	if !ok {
		return
	}
	for _, pr := range o.Protects {
		if pr == f {
			return
		}
	}
	setter(n, v)
}

// expandValueRefs 把 one value 里的 {字段} 引用替换成上游数据包的字段值
// （点路径如 {item.title} 由 jsonField 解析）。缺失字段 = 空串（上层按
// 「空值不写」跳过）。替换结果原样写入，不再二次扫描，避免值里的花括号
// 触发递归解析。
func expandValueRefs(tpl string, data map[string]any) string {
	if !strings.Contains(tpl, "{") {
		return tpl
	}
	var b strings.Builder
	rest := tpl
	for {
		start := strings.Index(rest, "{")
		if start < 0 {
			b.WriteString(rest)
			break
		}
		end := strings.Index(rest[start:], "}")
		if end < 0 {
			b.WriteString(rest)
			break
		}
		end += start
		b.WriteString(rest[:start])
		path := strings.TrimSpace(rest[start+1 : end])
		b.WriteString(packetField(data, path))
		rest = rest[end+1:]
	}
	return b.String()
}

// packetField 从上游数据包按点路径取字符串值（缺字段 = 空串）。
func packetField(data map[string]any, key string) string {
	if data == nil || key == "" {
		return ""
	}
	var cur any = data
	for _, p := range strings.Split(key, ".") {
		m, ok := cur.(map[string]any)
		if !ok {
			return ""
		}
		v, ok := m[p]
		if !ok {
			return ""
		}
		cur = v
	}
	return anyToStr(cur)
}

// applyCreateValues applies the JSON field map of a create-if-missing write
// (column → value; "now" resolves to the current unix seconds). Unknown
// columns are reported to the debug console and skipped, so a typo cannot
// silently write nothing.
func applyCreateValues(n *sheet.Node, raw string) {
	raw = strings.TrimSpace(raw)
	if n == nil || raw == "" {
		return
	}
	var fields map[string]any
	if err := json.Unmarshal([]byte(raw), &fields); err != nil {
		ReportToDebugConsole("", n.SessionID, "node_sheet_create",
			fmt.Sprintf("新建字段 JSON 解析失败：%v", err))
		return
	}
	for name, val := range fields {
		setter, ok := fieldSetters[name]
		if !ok {
			ReportToDebugConsole("", n.SessionID, "node_sheet_create",
				fmt.Sprintf("新建字段 %s 不是可写列，已忽略", name))
			continue
		}
		v := strings.TrimSpace(anyToStr(val))
		if v == "now" {
			v = strconv.FormatInt(time.Now().Unix(), 10)
		}
		if v == "" {
			continue
		}
		setter(n, v)
	}
}
