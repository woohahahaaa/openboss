// nodeui.go：@ui 新 UI 模型的组件目录与校验（layout / groups / showIf /
// align / width；组的行模板支持单行 row 与多行 lines，行内按钮的名词走
// rowLabel / itemLabel）。
//
// 节点界面是数据：函数的 @ui 块声明卡片长什么样，扫描器只抽取文本并做严格
// 校验（永不执行函数），渲染器按数据渲染、没有任何兜底。本文件是组件白名单
// 的唯一出处——扫描器与校验共用同一份目录；前端渲染器按
// shared/node-ui-spec.md 的总表实现同一份契约，禁止自造组件与 props。
package topology

import (
	"fmt"
	"sort"
	"strings"
)

// ---------------------------------------------------------------------------
// 组件目录：layout 元素允许的 component 与各自允许的 props（白名单）。
// ---------------------------------------------------------------------------

// uiPropKind 是组件目录里一个 prop 的 JSON 类型。
type uiPropKind int

const (
	propString      uiPropKind = iota // 字符串
	propBool                          // 布尔
	propNumber                        // 数字
	propStringArray                   // 字符串数组
	propAlign                         // 行内对齐：left|center|right
	propWidth                         // 行内宽度：auto|fill 或正数（px）
)

func (k uiPropKind) String() string {
	switch k {
	case propBool:
		return "布尔"
	case propNumber:
		return "数字"
	case propStringArray:
		return "字符串数组"
	case propAlign:
		return "left|center|right"
	case propWidth:
		return "auto|fill 或正数（px）"
	default:
		return "字符串"
	}
}

// uiComponentSpec 是组件目录的一条：允许的 props（不含所有元素公共的 key /
// component / showIf / align / width）与必填 props。多写一个未声明的 prop
// 即校验报错。
type uiComponentSpec struct {
	props    map[string]uiPropKind
	required []string
}

// propList 返回该组件允许的 props 清单（报错信息用）：组件自己的 props +
// 所有组件共有的可选 prop（align / width）。
func (s uiComponentSpec) propList() string {
	names := make([]string, 0, len(s.props)+len(uiCommonProps))
	for name := range s.props {
		names = append(names, name)
	}
	for name := range uiCommonProps {
		names = append(names, name)
	}
	sort.Strings(names)
	return strings.Join(names, "|")
}

// uiComponentCatalog 是 @ui layout 元素的组件白名单——唯一一份：扫描、校验
// 与 scripts/check.sh 的裁判步骤都读它。新增组件只能在这里加一条，并同步
// shared/node-ui-spec.md 的总表与前端渲染器。
var uiComponentCatalog = map[string]uiComponentSpec{
	"h1":      {props: map[string]uiPropKind{"text": propString}, required: []string{"text"}},
	"h2":      {props: map[string]uiPropKind{"text": propString}, required: []string{"text"}},
	"divider": {},
	// divider-weak：弱分割线（极细、低对比），给区块内的轻分隔用；强分隔仍走 divider。
	"divider-weak": {},
	"text":         {props: map[string]uiPropKind{"label": propString, "placeholder": propString, "default": propString}, required: []string{"label"}},
	"textarea":     {props: map[string]uiPropKind{"label": propString, "placeholder": propString, "default": propString, "rows": propNumber}, required: []string{"label"}},
	"number":       {props: map[string]uiPropKind{"label": propString, "placeholder": propString, "default": propNumber, "min": propNumber, "max": propNumber}, required: []string{"label"}},
	"switch":       {props: map[string]uiPropKind{"label": propString, "default": propBool}, required: []string{"label"}},
	"dropdown":     {props: map[string]uiPropKind{"label": propString, "options": propStringArray, "default": propString}, required: []string{"label", "options"}},
	"json":         {props: map[string]uiPropKind{"label": propString, "placeholder": propString, "default": propString}, required: []string{"label"}},
	"file":         {props: map[string]uiPropKind{"label": propString, "accept": propString}, required: []string{"label"}},
	"port":         {props: map[string]uiPropKind{"label": propString, "dir": propString}, required: []string{"label", "dir"}},
	"output":       {props: map[string]uiPropKind{"label": propString, "type": propString}, required: []string{"label", "type"}},
}

// uiCommonProps 是所有组件共有的可选 prop——行内排列（对齐与宽度，见
// shared/node-ui-spec.md §3.1）。不写 = 现状（渲染与历史卡片完全一致）；
// 写了就严格校验取值，非法值整节点不上架（与目录 prop 同一口径）。
var uiCommonProps = map[string]uiPropKind{
	"align": propAlign,
	"width": propWidth,
}

// uiComponentList 返回组件目录名清单（报错信息用）。
func uiComponentList() string {
	names := make([]string, 0, len(uiComponentCatalog))
	for name := range uiComponentCatalog {
		names = append(names, name)
	}
	sort.Strings(names)
	return strings.Join(names, "|")
}

// ---------------------------------------------------------------------------
// 参数角色判定：与前端 node-ui.ts 的 isInputParamOf / isConfigParamOf 同口径。
// ---------------------------------------------------------------------------

// uiParamIsInput 参数是否走输入口：显式 role=in，或缺省 role 且无声明默认值。
func uiParamIsInput(p Param) bool {
	return p.Role == "in" || (p.Role != "config" && !p.HasDefault)
}

// uiParamIsConfig 参数是否走配置区：显式 role=config，或缺省 role 且有默认值。
func uiParamIsConfig(p Param) bool {
	return p.Role == "config" || (p.Role != "in" && p.HasDefault)
}

// ---------------------------------------------------------------------------
// layout / groups 校验。
// ---------------------------------------------------------------------------

// uiShowIfRef 是一条待校验的 showIf 引用（收集后统一查同一作用域里的 key）。
type uiShowIfRef struct {
	where string // 元素位置（报错定位）
	key   string // 引用的另一个元素 key
}

// uiScope 是一次 layout 校验的作用域：顶层 layout，或某个组的 row 模板。
// key 只在同一作用域内唯一；showIf 只能引用同一作用域内的 key。
type uiScope struct {
	where    string            // 作用域名（"layout" / "groups.<名>.row"）
	top      bool              // 顶层：元素绑参数/出口；组行：元素绑数组元素字段
	params   map[string]Param  // @ui 声明的参数（按名）
	outs     map[string]bool   // @ui 声明的出口名
	keys     map[string]string // 元素 key → 出现位置（重复即报错）
	refs     []uiShowIfRef     // showIf 引用（收集后统一校验）
	usedOuts map[string]bool   // 顶层：已出现的出口（声明出口的覆盖检查）
}

// validateUILayout 校验 @ui 的 layout / groups（新 UI 模型）。layout 与 groups
// 都缺省时直接通过（老节点走注解推导的兼容路径）；只声明 groups 而没有
// layout、或声明了 layout 就按硬规则全量校验——错一条返回 error，由调用方
// 带上 文件#函数 让整个扫描失败（节点不上架，见 parseGoSource）。
func validateUILayout(ui uiDoc) error {
	if len(ui.Layout) == 0 && len(ui.Groups) == 0 {
		return nil
	}
	if len(ui.Layout) == 0 {
		return fmt.Errorf("groups 里的 %s 没有被 layout 的 repeat 行引用（缺少 layout）", strings.Join(sortedKeys(ui.Groups), "|"))
	}
	params := map[string]Param{}
	for _, p := range ui.Params {
		params[p.Name] = p
	}
	outs := map[string]bool{}
	for _, o := range ui.Outs {
		outs[o.Name] = true
	}

	// 1. 组声明：row 模板 / addLabel / addStart / removable。
	for _, name := range sortedKeys(ui.Groups) {
		if err := validateUIGroup(name, ui.Groups[name], params); err != nil {
			return err
		}
	}

	// 2. layout 行：元素行（非空数组）或 repeat 行。
	scope := &uiScope{where: "layout", top: true, params: params, outs: outs, keys: map[string]string{}, usedOuts: map[string]bool{}}
	usedGroups := map[string]int{}
	for i, row := range ui.Layout {
		where := fmt.Sprintf("layout[%d]", i)
		switch r := row.(type) {
		case []any:
			if len(r) == 0 {
				return fmt.Errorf("%s 是空行", where)
			}
			for j, el := range r {
				if err := scope.addElement(fmt.Sprintf("%s[%d]", where, j), el); err != nil {
					return err
				}
			}
		case map[string]any:
			group, err := scope.addRepeat(where, r)
			if err != nil {
				return err
			}
			usedGroups[group]++
		default:
			return fmt.Errorf("%s 不是元素行（应为元素数组或 repeat 行）", where)
		}
	}
	if err := scope.checkShowIf(); err != nil {
		return err
	}

	// 3. repeat 引用：组必须已声明、每组恰好引用一次（不重复、不悬空、不闲置）。
	for _, name := range sortedIntKeys(usedGroups) {
		if _, ok := ui.Groups[name]; !ok {
			return fmt.Errorf("layout 的 repeat 行引用了未声明的组 %q", name)
		}
		if usedGroups[name] > 1 {
			return fmt.Errorf("layout 里组 %q 被 repeat %d 次（每组最多一次）", name, usedGroups[name])
		}
	}
	for _, name := range sortedKeys(ui.Groups) {
		if usedGroups[name] == 0 {
			return fmt.Errorf("groups 里的 %q 没有被 layout 的 repeat 行引用", name)
		}
	}

	// 4. layout 完整：每个 @ui 参数恰好出现一次（控件、输入口或 repeat 目标）；
	// 声明出口的节点每个 out 也要出现一次（渲染器没有兜底，漏掉 = 卡片缺控件/
	// 缺连线锚点）。
	for _, p := range ui.Params {
		if _, ok := scope.keys[p.Name]; !ok {
			return fmt.Errorf("layout 里缺少参数 %q 的元素（layout 完整：每个参数恰好出现一次）", p.Name)
		}
	}
	for _, o := range ui.Outs {
		if !scope.usedOuts[o.Name] {
			return fmt.Errorf("layout 里缺少出口 %q 的 output 元素", o.Name)
		}
	}
	return nil
}

// validateUIGroup 校验一个组的声明与行模板：row（单行）与 lines（多行）二选一，
// 行模板里的元素进同一个作用域（key 唯一、showIf 跨行可见）。
func validateUIGroup(name string, raw any, params map[string]Param) error {
	where := "groups." + name
	g, ok := raw.(map[string]any)
	if !ok {
		return fmt.Errorf("%s 不是对象", where)
	}
	for _, field := range sortedKeys(g) {
		switch field {
		case "row", "lines", "addLabel", "addStart", "removable", "rowLabel", "itemLabel":
		default:
			return fmt.Errorf("%s 不接受字段 %q（只许 row/lines/addLabel/addStart/removable/rowLabel/itemLabel）", where, field)
		}
	}
	lines, multiline, err := uiGroupLines(where, g)
	if err != nil {
		return err
	}
	label, _ := g["addLabel"].(string)
	if strings.TrimSpace(label) == "" {
		return fmt.Errorf("%s 缺少 addLabel（新增行按钮文案）", where)
	}
	for _, field := range []string{"addStart", "removable"} {
		if v, ok := g[field]; ok {
			if _, isBool := v.(bool); !isBool {
				return fmt.Errorf("%s 的 %s 必须是布尔", where, field)
			}
		}
	}
	// 行内按钮的名词（可选）：写了就必须是非空字符串——按钮文案由渲染器拼
	// （＋<rowLabel> / ✕删<rowLabel> / ＋<itemLabel> / ✕删<itemLabel>），空串会
	// 拼出光秃秃的图标。
	for _, field := range []string{"rowLabel", "itemLabel"} {
		if v, ok := g[field]; ok {
			text, isStr := v.(string)
			if !isStr || strings.TrimSpace(text) == "" {
				return fmt.Errorf("%s 的 %s 必须是非空字符串（行内按钮里的名词）", where, field)
			}
		}
	}
	scopeWhere := where + ".row"
	if multiline {
		scopeWhere = where + ".lines"
	}
	scope := &uiScope{where: scopeWhere, top: false, params: params, keys: map[string]string{}}
	for i, line := range lines {
		for j, el := range line {
			cellWhere := fmt.Sprintf("%s.row[%d]", where, j)
			if multiline {
				cellWhere = fmt.Sprintf("%s.lines[%d][%d]", where, i, j)
			}
			if err := scope.addElement(cellWhere, el); err != nil {
				return err
			}
		}
	}
	return scope.checkShowIf()
}

// uiGroupLines 取一个组的行模板并归一成「行的数组」：row（单行，旧写法）与
// lines（多行，新写法）二选一——都缺或都写都报错；每行必须是非空元素数组。
// 第二个返回值标记模板是否走的 lines 多行写法（报错定位用）。
func uiGroupLines(where string, g map[string]any) ([][]any, bool, error) {
	rowRaw, hasRow := g["row"]
	linesRaw, hasLines := g["lines"]
	if hasRow == hasLines {
		return nil, false, fmt.Errorf("%s 必须恰好给一个行模板：row（单行）或 lines（多行）", where)
	}
	if hasRow {
		row, ok := rowRaw.([]any)
		if !ok || len(row) == 0 {
			return nil, false, fmt.Errorf("%s 的 row 模板必须是非空元素数组", where)
		}
		return [][]any{row}, false, nil
	}
	raw, ok := linesRaw.([]any)
	if !ok || len(raw) == 0 {
		return nil, true, fmt.Errorf("%s 的 lines 模板必须是非空行数组（每行一个非空元素数组）", where)
	}
	lines := make([][]any, 0, len(raw))
	for i, lineRaw := range raw {
		line, ok := lineRaw.([]any)
		if !ok || len(line) == 0 {
			return nil, true, fmt.Errorf("%s 的 lines[%d] 必须是非空元素数组", where, i)
		}
		lines = append(lines, line)
	}
	return lines, true, nil
}

// addElement 校验并登记一个元素（key / component / props / showIf / 绑定）。
func (s *uiScope) addElement(where string, raw any) error {
	el, ok := raw.(map[string]any)
	if !ok {
		return fmt.Errorf("%s 不是元素对象", where)
	}
	key, ok := el["key"].(string)
	if !ok || key == "" {
		return fmt.Errorf("%s 缺少 key", where)
	}
	if prev, dup := s.keys[key]; dup {
		return fmt.Errorf("%s 的 key %q 重复（已在 %s 出现）", where, key, prev)
	}
	component, ok := el["component"].(string)
	if !ok || component == "" {
		return fmt.Errorf("%s 缺少 component", where)
	}
	spec, ok := uiComponentCatalog[component]
	if !ok {
		return fmt.Errorf("%s 的 component=%q 不在组件目录（%s）", where, component, uiComponentList())
	}
	for _, prop := range sortedKeys(el) {
		switch prop {
		case "key", "component", "showIf":
			continue
		}
		if kind, common := uiCommonProps[prop]; common {
			if err := uiCheckPropKind(where, component, prop, el[prop], kind); err != nil {
				return err
			}
			continue
		}
		kind, allowed := spec.props[prop]
		if !allowed {
			return fmt.Errorf("%s 的 %s 组件不接受 prop %q（允许：%s）", where, component, prop, spec.propList())
		}
		if err := uiCheckPropKind(where, component, prop, el[prop], kind); err != nil {
			return err
		}
	}
	for _, prop := range spec.required {
		v, ok := el[prop]
		if !ok {
			return fmt.Errorf("%s 的 %s 组件缺少必填 prop %q", where, component, prop)
		}
		if text, isStr := v.(string); isStr && strings.TrimSpace(text) == "" {
			return fmt.Errorf("%s 的 %s 组件 %q 不能为空", where, component, prop)
		}
	}
	if component == "dropdown" {
		if def, ok := el["default"].(string); ok {
			opts, _ := el["options"].([]any)
			found := false
			for _, o := range opts {
				if opt, _ := o.(string); opt == def {
					found = true
					break
				}
			}
			if !found {
				return fmt.Errorf("%s 的 dropdown default %q 不在 options 里", where, def)
			}
		}
	}
	if component == "number" {
		if min, ok := el["min"].(float64); ok {
			if max, ok := el["max"].(float64); ok && min > max {
				return fmt.Errorf("%s 的 number min=%v 大于 max=%v", where, min, max)
			}
		}
	}
	if err := s.bindElement(where, component, key, el); err != nil {
		return err
	}
	s.keys[key] = where
	if raw, ok := el["showIf"]; ok {
		ref, err := parseUIShowIf(where, raw)
		if err != nil {
			return err
		}
		s.refs = append(s.refs, ref)
	}
	return nil
}

// addRepeat 校验并登记一条 repeat 行：{"key": 序列化目标参数, "repeat": 组名,
// "showIf": …}。整组就是数组——行序列按 key 序列化进目标参数。
func (s *uiScope) addRepeat(where string, row map[string]any) (string, error) {
	for _, field := range sortedKeys(row) {
		switch field {
		case "key", "repeat", "showIf":
		default:
			return "", fmt.Errorf("%s 的 repeat 行不接受字段 %q（只许 key/repeat/showIf）", where, field)
		}
	}
	key, ok := row["key"].(string)
	if !ok || key == "" {
		return "", fmt.Errorf("%s 的 repeat 行缺少 key（组序列化的目标参数名）", where)
	}
	group, ok := row["repeat"].(string)
	if !ok || group == "" {
		return "", fmt.Errorf("%s 的 repeat 行缺少 repeat（组名）", where)
	}
	if prev, dup := s.keys[key]; dup {
		return "", fmt.Errorf("%s 的 key %q 重复（已在 %s 出现）", where, key, prev)
	}
	p, ok := s.params[key]
	if !ok {
		return "", fmt.Errorf("%s 的 repeat 目标 %q 不在 params 里", where, key)
	}
	if !uiParamIsConfig(p) {
		return "", fmt.Errorf("%s 的 repeat 目标 %q 不是配置参数（组序列化写入配置，输入口的值来自连线）", where, key)
	}
	s.keys[key] = where
	if raw, ok := row["showIf"]; ok {
		ref, err := parseUIShowIf(where, raw)
		if err != nil {
			return "", err
		}
		s.refs = append(s.refs, ref)
	}
	return group, nil
}

// bindElement 校验元素 key 的绑定：顶层元素绑参数或出口，组行元素绑数组
// 元素字段（自由 key）；port/output 的连线锚点只在顶层出现。
func (s *uiScope) bindElement(where, component, key string, el map[string]any) error {
	switch component {
	case "h1", "h2", "divider", "divider-weak":
		// 装饰元素：自由 key，但不许与参数/出口重名（showIf 引用会含糊）。
		if s.top {
			if _, isParam := s.params[key]; isParam {
				return fmt.Errorf("%s 的 %s 装饰元素 key %q 与参数重名", where, component, key)
			}
			if s.outs[key] {
				return fmt.Errorf("%s 的 %s 装饰元素 key %q 与出口重名", where, component, key)
			}
		}
	case "port":
		dir, _ := el["dir"].(string)
		if dir != "in" && dir != "out" {
			return fmt.Errorf("%s 的 port dir=%q 不合法（in|out）", where, dir)
		}
		if !s.top {
			if dir == "out" {
				return fmt.Errorf("%s 的组行内不允许出口（port dir=out）：分支出口由画布按行渲染", where)
			}
			return nil
		}
		if dir == "out" {
			return s.bindOutput(where, key)
		}
		p, ok := s.params[key]
		if !ok {
			return fmt.Errorf("%s 的输入口 %q 不在 params 里", where, key)
		}
		if !uiParamIsInput(p) {
			return fmt.Errorf("%s 的输入口 %q 不是输入参数（role=in 或无默认值）", where, key)
		}
	case "output":
		if !s.top {
			return fmt.Errorf("%s 的组行内不允许 output 元素：分支出口由画布按行渲染", where)
		}
		return s.bindOutput(where, key)
	default:
		// 控件组件：顶层绑配置参数；组行绑数组元素字段（自由 key）。
		if !s.top {
			return nil
		}
		p, ok := s.params[key]
		if !ok {
			return fmt.Errorf("%s 的 %s 控件 %q 不在 params 里", where, component, key)
		}
		if !uiParamIsConfig(p) {
			return fmt.Errorf("%s 的 %s 控件 %q 不是配置参数（role=in 的参数是输入口）", where, component, key)
		}
	}
	return nil
}

// bindOutput 校验出口元素的 key：声明了 @ui outs 的节点只许用声明名；没有
// outs 的节点出口 key 自由（动态出口如 Condition 的分支/other）。
func (s *uiScope) bindOutput(where, key string) error {
	if len(s.outs) == 0 {
		return nil
	}
	if !s.outs[key] {
		return fmt.Errorf("%s 的出口 %q 不在 @ui outs 里（声明出口：%s）", where, key, strings.Join(sortedBoolKeys(s.outs), "|"))
	}
	s.usedOuts[key] = true
	return nil
}

// checkShowIf 校验收集到的 showIf 引用：key 必须出现在同一作用域里。
func (s *uiScope) checkShowIf() error {
	for _, ref := range s.refs {
		if _, ok := s.keys[ref.key]; !ok {
			return fmt.Errorf("%s 的 showIf 引用的 key %q 不存在（只能引用同一作用域里的元素）", ref.where, ref.key)
		}
	}
	return nil
}

// parseUIShowIf 解析元素级 showIf：{"key": 另一元素, "equals": "…"} 或
// {"key": 另一元素, "in": ["…"]}——纯视图条件，两个运算符二选一。
func parseUIShowIf(where string, raw any) (uiShowIfRef, error) {
	ref := uiShowIfRef{where: where}
	m, ok := raw.(map[string]any)
	if !ok {
		return ref, fmt.Errorf("%s 的 showIf 不是对象", where)
	}
	for _, field := range sortedKeys(m) {
		switch field {
		case "key", "equals", "in":
		default:
			return ref, fmt.Errorf("%s 的 showIf 不接受字段 %q（只许 key/equals/in）", where, field)
		}
	}
	key, ok := m["key"].(string)
	if !ok || key == "" {
		return ref, fmt.Errorf("%s 的 showIf 缺少 key（被引用的元素）", where)
	}
	ref.key = key
	_, hasEquals := m["equals"]
	_, hasIn := m["in"]
	if hasEquals == hasIn {
		return ref, fmt.Errorf("%s 的 showIf 必须恰好一个运算符：equals 或 in", where)
	}
	if hasEquals {
		if _, ok := m["equals"].(string); !ok {
			return ref, fmt.Errorf("%s 的 showIf equals 必须是字符串", where)
		}
		return ref, nil
	}
	arr, ok := m["in"].([]any)
	if !ok || len(arr) == 0 {
		return ref, fmt.Errorf("%s 的 showIf in 必须是非空字符串数组", where)
	}
	for _, v := range arr {
		if _, ok := v.(string); !ok {
			return ref, fmt.Errorf("%s 的 showIf in 必须是非空字符串数组", where)
		}
	}
	return ref, nil
}

// uiCheckPropKind 校验一个 prop 的 JSON 类型与目录声明一致。
func uiCheckPropKind(where, component, prop string, v any, kind uiPropKind) error {
	bad := func() error {
		return fmt.Errorf("%s 的 %s.%s 必须是%s", where, component, prop, kind)
	}
	switch kind {
	case propString:
		if _, ok := v.(string); !ok {
			return bad()
		}
	case propBool:
		if _, ok := v.(bool); !ok {
			return bad()
		}
	case propNumber:
		if _, ok := v.(float64); !ok {
			return bad()
		}
	case propStringArray:
		arr, ok := v.([]any)
		if !ok || len(arr) == 0 {
			return bad()
		}
		for _, item := range arr {
			if text, ok := item.(string); !ok || strings.TrimSpace(text) == "" {
				return bad()
			}
		}
	case propAlign:
		s, ok := v.(string)
		if !ok || (s != "left" && s != "center" && s != "right") {
			return bad()
		}
	case propWidth:
		switch w := v.(type) {
		case string:
			if w != "auto" && w != "fill" {
				return bad()
			}
		case float64:
			if w <= 0 {
				return bad()
			}
		default:
			return bad()
		}
	}
	return nil
}

// sortedKeys 返回 map 的键清单（排序，保证报错稳定）。
func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// sortedIntKeys 返回计数 map 的键清单（排序）。
func sortedIntKeys(m map[string]int) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// sortedBoolKeys 返回集合的键清单（排序）。
func sortedBoolKeys(m map[string]bool) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
