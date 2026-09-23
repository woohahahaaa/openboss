// Package base is the hidden foundation of the node system: the data-sheet
// engine (this file), the canvas execution engine (engine.go) and the
// process-wide runtime wiring (runtime.go).
//
// System rule: a base component (a file named "_..." or ".", or the base/
// folder itself) is never scanned into the node panel — it exists only as
// code for subcomponents to build on. The visible data-table nodes (e.g.
// Session Activity Sheet) wrap this engine and pass in just their own table
// name, ID and the protected fields.
package base

import (
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// sheetRef is the real Session Activity Sheet the data-table family edits.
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
	Sheet      string   // 表名（由子组件固定，如"会话活动表"）
	SheetID    string   // 组件的唯一 ID（如 sheet.session_activity）
	Protects   []string // 不可编辑字段：这些字段被锁定，节点流程改不动
	KeyField   string   // 身份键字段：按哪个字段定位记录（如"会话ID"）
	KeyValue   string   // 身份键的值：定位到哪一条记录
	Locate     map[string]string // 复合定位条件：字段名 → 匹配值（如 hostID/agentID/sessionID）。
	// 非空时优先于 KeyField/KeyValue，条件间 AND；值为空串的键 = 通配。
	WriteField string   // 要改写的字段名；为空 = 只读查询
	NewValue   string   // 改写后的新值
	// ConstantValue 是该节点连入的常量值：新值某项留空时用它（如静默阈值
	// 由常量节点给出），仍为空则跳过该字段不写。
	ConstantValue string // 连入的常量节点值
	Mode          string // 只读 / 先写后读（默认"先写后读"）
}

// fieldSetters maps the query/write field names (same keys the canvas
// config uses) onto the real sheet.Node fields. Values are plain strings
// from the canvas; last value survives the "+1" delta and the "now" macro.
var fieldSetters = map[string]func(n *sheet.Node, v string) bool{
	"State":       strPtrSetter(func(n *sheet.Node) *string { return &n.State }),
	"StateColor": strPtrSetter(func(n *sheet.Node) *string { return &n.StateColor }),
	"LastValidAt":        i64Setter(func(n *sheet.Node) *int64 { return &n.LastValidAt }),
	"LastActivityAgo":    intSetter(func(n *sheet.Node) *int { return &n.LastActivityAgo }),
	"StoppedAt":          i64Setter(func(n *sheet.Node) *int64 { return &n.StoppedAt }),
	"SickAt":             i64Setter(func(n *sheet.Node) *int64 { return &n.SickAt }),
	"ReminderedCount":    intSetter(func(n *sheet.Node) *int { return &n.ReminderedCount }),
	"LastRemindedAt":     i64Setter(func(n *sheet.Node) *int64 { return &n.LastRemindedAt }),
	"LastQueryStatus":    strPtrSetter(func(n *sheet.Node) *string { return &n.LastQueryStatus }),
	"NotFoundStreak":     intSetter(func(n *sheet.Node) *int { return &n.NotFoundStreak }),
	"NotFoundStreakAt":   i64Setter(func(n *sheet.Node) *int64 { return &n.NotFoundStreakAt }),
	"QuietSeconds":       intSetter(func(n *sheet.Node) *int { return &n.QuietSeconds }),
	"Frozen":             boolSetter(func(n *sheet.Node) *bool { return &n.Frozen }),
	"ProgressPercent":    piSetter(func(n *sheet.Node) **int { return &n.ProgressPercent }),
	"RemainingSeconds":   pi64Setter(func(n *sheet.Node) **int64 { return &n.RemainingSeconds }),
	"ProgressReportedAt": i64Setter(func(n *sheet.Node) *int64 { return &n.ProgressReportedAt }),
	"ProgressAnchorAt":   i64Setter(func(n *sheet.Node) *int64 { return &n.ProgressAnchorAt }),
	"ProgressPaused":     boolSetter(func(n *sheet.Node) *bool { return &n.ProgressPaused }),
	"ProgressSkipped":    boolSetter(func(n *sheet.Node) *bool { return &n.ProgressSkipped }),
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
		i, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
		if err != nil {
			return false
		}
		*p = i
		return true
	}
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

func boolSetter(f func(*sheet.Node) *bool) func(*sheet.Node, string) bool {
	return func(n *sheet.Node, v string) bool {
		p := f(n)
		if p == nil {
			return false
		}
		*p = v == "true" || v == "1"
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
//（距上次提醒秒/终态已过秒）are deterministic under a fake clock.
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

// SnapshotNode flattens one real sheet.Node into the uppercase-camel field map
// the canvas nodes and conditional splitters operate on.
func SnapshotNode(n *sheet.Node) map[string]any {
	if n == nil {
		return nil
	}
	out := map[string]any{
		"sessionID":   n.SessionID,
		"State":       n.State,
		"StateColor": n.StateColor,
		"LastValidAt":        n.LastValidAt,
		"LastActivityAgo":    n.LastActivityAgo,
		"StoppedAt":          n.StoppedAt,
		"SickAt":             n.SickAt,
		"ReminderedCount":    n.ReminderedCount,
		"LastRemindedAt":     n.LastRemindedAt,
		"LastQueryStatus":    n.LastQueryStatus,
		"NotFoundStreak":     n.NotFoundStreak,
		"NotFoundStreakAt":   n.NotFoundStreakAt,
		"QuietSeconds":       n.QuietSeconds,
		"Frozen":             n.Frozen,
		"ProgressAnchorAt":   n.ProgressAnchorAt,
		"ProgressReportedAt": n.ProgressReportedAt,
		"ProgressPaused":     n.ProgressPaused,
		"ProgressSkipped":    n.ProgressSkipped,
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
	// 衍生字段：供画布条件分流做时间差门控（提醒冷却 / 终态宽限）。
	// LastRemindedAt=0 表示从未提醒过 → 冷却视为早已过（输出极大值，
	// 与硬编码 "LastRemindedAt == 0 || elapsed >= quiet" 的或语义一致）；
	// 终态取 StoppedAt/SickAt/MissingAt 的最大者，0 表示非终态。
	out["距上次提醒秒"] = 1 << 30
	if n.LastRemindedAt > 0 {
		out["距上次提醒秒"] = nowFn().Unix() - n.LastRemindedAt
	}
	terminalAt := n.StoppedAt
	if n.SickAt > terminalAt {
		terminalAt = n.SickAt
	}
	if n.MissingAt > terminalAt {
		terminalAt = n.MissingAt
	}
	out["终态已过秒"] = 0
	if terminalAt > 0 {
		out["终态已过秒"] = nowFn().Unix() - terminalAt
	}
	return out
}

// EditSheet is 编辑数据表：the real "locate → write (optional) → read back"
// flow against the Session Activity Sheet. Macros now/+1 are resolved on
// write; a missing record still yields an empty snapshot (reads do not
// create nodes — activity creation is the trigger nodes' job).
func EditSheet(o SheetOption) map[string]any {
	mode := o.Mode
	if mode == "" {
		mode = "先写后读"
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
	// Locate→write (macros resolved)→read-back as the possibly updated node.
	if n != nil && o.WriteField != "" {
		fields := strings.Split(o.WriteField, ";")
		vals := strings.Split(o.NewValue, ";")
		for i, f := range fields {
			if strings.TrimSpace(f) == "" {
				continue
			}
			v := ""
			if i < len(vals) {
				v = strings.TrimSpace(vals[i])
			}
			if v == "now" {
				v = strconv.FormatInt(time.Now().Unix(), 10)
			}
			// 空新值：优先用连入的常量节点值（如静默阈值由常量给出）；
			// 仍为空 = "不写这个字段"，防止用空串擦掉 State 等关键字段。
			if v == "" {
				v = strings.TrimSpace(o.ConstantValue)
				if v == "" {
					continue
				}
			}
			if setter, ok := fieldSetters[f]; ok && n != nil {
				locked := false
				for _, pr := range o.Protects {
					if pr == f {
						locked = true
						break
					}
				}
				if !locked {
					setter(n, v)
				}
			}
		}
	}
	written := n != nil && o.WriteField != ""
	var record map[string]any
	if n != nil {
		record = SnapshotNode(n)
	} else {
		record = map[string]any{o.KeyField: key}
	}
	return map[string]any{
		"sheet":   o.Sheet,
		"sheetId": o.SheetID,
		"mode":    mode,
		"定位":      key,
		"受保护字段":   o.Protects,
		"写入字段":    o.WriteField,
		"新值":      o.NewValue,
		"已写":      written,
		"记录":      record,
	}
}
