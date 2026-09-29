package base

import (
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"
)

// ---------------------------------------------------------------------------
// 画布执行引擎
// ---------------------------------------------------------------------------

// flowNode 是画布节点在引擎视图的最小投影（浏览器 persistFlow 的字段）。
// 两种节点：function（扫描出来的节点函数）与 foreach（可执行容器——像编组
// 一样把一个「逐条处理」的子流程装在里面，数组从容器进入，内部节点按元素
// 各跑一遍）。
type flowNode struct {
	ID   string `json:"id"`
	Type string `json:"type"`
	Data struct {
		Node struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"node"`
		Title      string            `json:"title"`
		Children   []string          `json:"children"`
		ArrayField string            `json:"arrayField"`
		Values     map[string]string `json:"values"`
	} `json:"data"`
}

// isContainer 报告该节点是否为可执行容器（Foreach 容器）。
func (n flowNode) isContainer() bool { return n.Type == "foreach" }

// label 是节点在错误信息里的人类可读名。
func (n flowNode) label() string {
	if n.isContainer() {
		if n.Data.Title != "" {
			return n.Data.Title
		}
		return "Foreach容器"
	}
	return n.Data.Node.Name
}

type flowEdge struct {
	Source       string `json:"source"`
	Target       string `json:"target"`
	SourceHandle string `json:"sourceHandle"`
	TargetHandle string `json:"targetHandle"`
}

type flowDoc struct {
	LayoutV int        `json:"layoutV"`
	Nodes   []flowNode `json:"nodes"`
	Edges   []flowEdge `json:"edges"`
}

// NodeContext 是一次节点执行的上下文：节点名、画布配置值、上游数据包、
// 辅助输入口（如 in:比较值）收到的包。Aux 按节点 ID 归集。Packet 可以是整包
// map（多数节点）或数组（数组直传节点：读取「命中所有」/ 查询 EYE 的输出，
// 由 Foreach 容器/节点直接消费）。
type NodeContext struct {
	ID     string
	Name   string
	Values map[string]string
	Packet any
	Aux    map[string]map[string]any
}

// NodeRunner 按节点名执行节点实现。节点函数是中文名（Go 里不可跨包调用），
// 所以引擎与分派分属两层：引擎在这里（隐藏包 base），分派表由 nodelogic 包
// 提供（NodeRunner 变量，不是函数——扫描器只把顶层函数扫成面板节点）。
// 输出可以是整包 map，也可以是数组——数组直接作为数据流内容下发。
type NodeRunner func(NodeContext) (any, error)

// Engine 是一套已解析画布的只读执行视图：由浏览器/后端保存的 flow 文档构建，
// 对每个事件从触发节点起做广度优先执行。不可变构建 + 并发读安全。
// 常量节点是普通数据源：每次执行前先把每个「常量」节点求值并沿连线送达
// 辅助输入口（in:比较值 / in:常量值，不属于主数据流，不触发节点执行）。
type Engine struct {
	nodes  map[string]flowNode
	outs   map[string][]flowEdge // source -> edges
	runner NodeRunner
}

// NewEngine 解析 flow 文档 JSON；仅保留 type=function 的可执行节点。
func NewEngine(flowJSON []byte, runner NodeRunner) (*Engine, error) {
	if runner == nil {
		return nil, fmt.Errorf("节点引擎缺少节点分派表")
	}
	var doc flowDoc
	if err := json.Unmarshal(flowJSON, &doc); err != nil {
		return nil, fmt.Errorf("节点引擎解析画布: %w", err)
	}
	e := &Engine{nodes: map[string]flowNode{}, outs: map[string][]flowEdge{}, runner: runner}
	for _, n := range doc.Nodes {
		if n.Type == "foreach" {
			// 可执行容器：参与执行，但没有节点函数（由引擎展开逐条执行）。
			e.nodes[n.ID] = n
			continue
		}
		if n.Type != "function" || n.Data.Node.Name == "" {
			continue
		}
		e.nodes[n.ID] = n
	}
	// 构建出边表。
	for _, ed := range doc.Edges {
		if _, sok := e.nodes[ed.Source]; !sok {
			continue
		}
		if _, tok := e.nodes[ed.Target]; !tok {
			continue
		}
		e.outs[ed.Source] = append(e.outs[ed.Source], ed)
	}
	return e, nil
}

// 找到触发头节点（EyeEvent）⇒ 该画布只承载一个事件入口（入口1）。
func (e *Engine) trigger() (string, bool) {
	ids := make([]string, 0, len(e.nodes))
	for id := range e.nodes {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		if e.nodes[id].Data.Node.Name == "EyeEvent" {
			return id, true
		}
	}
	return "", false
}

// TimerSpec 描述画布上一个可自计时的 Timer 节点：节点 ID + 周期秒。
type TimerSpec struct {
	ID        string
	PeriodSec int
}

// Timers 列出画布上全部 Timer 节点及其周期，供外部 ticker 按周期驱动
//（Timer 自计时：引擎本身无定时器，由宿主以 RunTimer 周期调用实现）。
func (e *Engine) Timers() []TimerSpec {
	ids := make([]string, 0, len(e.nodes))
	for id := range e.nodes {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	out := make([]TimerSpec, 0, 2)
	for _, id := range ids {
		n := e.nodes[id]
		if n.Data.Node.Name != "Timer" {
			continue
		}
		sec, err := strconv.Atoi(strings.TrimSpace(n.Data.Values["periodSeconds"]))
		if err != nil || sec <= 0 {
			continue
		}
		out = append(out, TimerSpec{ID: id, PeriodSec: sec})
	}
	return out
}

// RunTimer 从指定 Timer 节点起跑一次整链（自计时的触发入口：宿主 ticker
// 到期调用）。packet 通常是空触发拍；链上节点按自己的配置读表/取包。
func (e *Engine) RunTimer(id string, packet map[string]any) error {
	n, ok := e.nodes[id]
	if !ok || n.Data.Node.Name != "Timer" {
		return fmt.Errorf("节点 %s 不是 Timer", id)
	}
	if packet == nil {
		packet = map[string]any{}
	}
	return e.runFrom(id, packet)
}

// pollTrigger 找入口3 的扫表触发节点：名为 Timer 且 periodSeconds=1 的实例。
func (e *Engine) pollTrigger() (string, bool) {
	return e.timerTrigger("1")
}

// HasTimerPeriod 报告画布是否携带指定周期（秒）的 Timer 节点（timerTrigger
// 的公开只读视图，供 app 层装配判断）。
func (e *Engine) HasTimerPeriod(sec string) bool {
	_, ok := e.timerTrigger(sec)
	return ok
}

// pollResultTrigger 找入口2 的轮询触发节点：名为 Timer 且 periodSeconds=30 的实例。
func (e *Engine) pollResultTrigger() (string, bool) {
	return e.timerTrigger("30")
}

func (e *Engine) timerTrigger(sec string) (string, bool) {
	ids := make([]string, 0, len(e.nodes))
	for id := range e.nodes {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		n := e.nodes[id]
		if n.Data.Node.Name == "Timer" && n.Data.Values["periodSeconds"] == sec {
			return id, true
		}
	}
	return "", false
}

// Run 执行一次 EYE 事件：从 EyeEvent 节点开始按连线广播数据包。
func (e *Engine) Run(event map[string]any) error {
	start, ok := e.trigger()
	if !ok {
		return fmt.Errorf("画布缺少 EyeEvent 入口")
	}
	return e.runFrom(start, event)
}

// RunPoll 执行一次扫表周期（入口3）：对一个 session 的数据包从
// Timer(periodSeconds=1) 节点起跑（调用方逐 session 调用）。
func (e *Engine) RunPoll(packet map[string]any) error {
	start, ok := e.pollTrigger()
	if !ok {
		return fmt.Errorf("画布缺少 Timer(periodSeconds=1) 扫表入口")
	}
	return e.runFrom(start, packet)
}

// RunPollResult 执行一次轮询结果处理（入口2）：从一个空触发包（投递即执行
// 信号）从 Timer(periodSeconds=30) 节点起跑。
func (e *Engine) RunPollResult(packet map[string]any) error {
	start, ok := e.pollResultTrigger()
	if !ok {
		return fmt.Errorf("画布缺少 Timer(periodSeconds=30) 轮询入口")
	}
	return e.runFrom(start, packet)
}

// runFrom 从指定节点开始执行整条链。「投递即执行信号」：引擎把数据包投到
// 节点的输入口这个动作就是执行——包内容有没有业务字段由节点自己判，触发器
// （Timer）输出的纯触发拍同样驱动下游。辅助输入口（in:比较值 / in:常量值 /
// in:匹配值 等非 data 口）收到的数据包不触发节点执行，只暂存在 aux 供节点取值。
func (e *Engine) runFrom(start string, event map[string]any) error {
	if ActiveRuntime() == nil {
		return fmt.Errorf("节点引擎未装配 runtime")
	}
	aux := map[string]map[string]any{}
	// 先求值所有 Constant 节点：它们是数据源，不挂在主链上。
	ids := make([]string, 0, len(e.nodes))
	for id := range e.nodes {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		n := e.nodes[id]
		if n.Data.Node.Name != "Constant" {
			continue
		}
		out, err := e.runner(ctxOf(n, nil, aux))
		if err != nil {
			return fmt.Errorf("节点 %s(%s) 执行: %w", n.ID, n.Data.Node.Name, err)
		}
		e.deliver(n, out, nil, nil, aux)
	}
	queue := []qEntry{{nodeID: start, packet: event}}
	return e.drain(queue, aux)
}

// drain 执行主队列直到排空。Delay 节点的输出带延迟标记（delaySeconds）时，
// 本包的下游投递被挂起指定秒数后异步续跑（独立队列），不阻塞本队列——
// 循环支线靠它实现「睡 N 秒再查一次」的节奏，画布上的回环边由此不会死循环
// 占用当前执行。
func (e *Engine) drain(queue []qEntry, aux map[string]map[string]any) error {
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		n := e.nodes[cur.nodeID]
		if n.isContainer() {
			// 可执行容器：数组从容器进入，内部成员按元素各跑一遍。
			if err := e.runContainer(n, cur.packet, &queue, aux); err != nil {
				return err
			}
			continue
		}
		out, err := e.runner(ctxOf(n, cur.packet, aux))
		if err != nil {
			return fmt.Errorf("节点 %s(%s) 执行: %w", n.ID, n.Data.Node.Name, err)
		}
		if d, ok := popDelay(out); ok {
			e.scheduleDelayed(n, out, cur.packet, d, aux)
			continue
		}
		e.deliver(n, out, cur.packet, &queue, aux)
	}
	return nil
}

// runContainer 展开一个 Foreach 容器：数组从容器进入（数据包本身可以是数组，
// 也可以是一个 map 的 arrayField 字段），逐元素构造元素包投递给「容器内部的
// 根成员」——根 = 没有被同容器其它成员指向的直属成员（因此不需要画一条从容
// 器到首个成员的显式入口边，进去画逻辑即可）。按「元素成组」投递：同一元素
// 的各根成员连续入队，保证元素级的外接比较值/常量值在被下一个元素覆盖前就用
// 掉，不串值。元素包与 Foreach 节点一致 = {item, index, 上游原字段...}，且
// 元素是 map（记录快照）时其字段平铺到包顶层。
//
// 容器本身只是「分发口」，不产出数据：内部节点各跑各的（该写表写表、该发
// 提醒发提醒）。若容器有出边，出边在展开前先按原包投递一次（透传语义）。
func (e *Engine) runContainer(c flowNode, packet any, q *[]qEntry, aux map[string]map[string]any) error {
	inner := map[string]bool{}
	for _, id := range c.Data.Children {
		if id == "" || id == c.ID {
			continue
		}
		if _, ok := e.nodes[id]; ok {
			inner[id] = true
		}
	}
	if len(inner) == 0 {
		return nil
	}
	// 容器出边透传：先把原包投给容器自身的出边，支持「容器后接后续链」。
	e.deliver(c, packet, packet, q, aux)

	// 内部根：没有被同容器其它成员「数据边」指向的成员。外接值边（in:比较值 等
	// 非 data 口）只是取值，不构成数据流入口——被外接值喂养的成员照样是根，
	// 它自己需要接收元素包。
	hasIncoming := map[string]bool{}
	hasAuxIncoming := map[string]bool{}
	for src, eds := range e.outs {
		if !inner[src] {
			continue
		}
		for _, ed := range eds {
			if !inner[ed.Target] {
				continue
			}
			if port, ok := auxPort(ed.TargetHandle); ok && port != "data" {
				// 外接值边：不改变根判定，但让消费者排在生产者之后。
				hasAuxIncoming[ed.Target] = true
				continue
			}
			hasIncoming[ed.Target] = true
		}
	}
	roots := make([]string, 0, len(inner))
	for id := range inner {
		if !hasIncoming[id] {
			roots = append(roots, id)
		}
	}
	// 生产外接值的根先跑，消费的根后跑；同类内按 ID 稳定排序。
	sort.Slice(roots, func(i, j int) bool {
		ai, aj := hasAuxIncoming[roots[i]], hasAuxIncoming[roots[j]]
		if ai != aj {
			return !ai
		}
		return roots[i] < roots[j]
	})
	if len(roots) == 0 {
		return nil
	}

	// 数组直接进来：整包就是数组（读取「命中所有」/ 查询 EYE 的输出），字段
	// 名留空也行；整包是 map 时按 arrayField 取数组字段（旧画布兼容）。
	var items []any
	if arr, ok := packet.([]any); ok {
		items = arr
	} else if arr, ok := packet.([]string); ok {
		items = boxStrings(arr)
	} else if m, ok := packet.(map[string]any); ok {
		field := strings.TrimSpace(c.Data.ArrayField)
		if field == "" {
			field = "items"
		}
		items = arrayItems(m[field])
	}
	for i, it := range items {
		for _, r := range roots {
			if q != nil {
				*q = append(*q, qEntry{nodeID: r, packet: itemPacket(packet, it, i)})
			}
		}
	}
	return nil
}

// itemPacket 构造一个「逐元素」数据包：上游原字段 + item/index + 元素字段平铺
// （map 元素如记录快照；不覆盖上游已有键，item/index 本身不被覆盖）。上游是
// 数组时没有可平铺的原字段，元素包就是 item/index + 元素字段。
func itemPacket(upstream any, item any, index int) map[string]any {
	var rec map[string]any
	if m, ok := item.(map[string]any); ok {
		rec = m
	}
	m := make(map[string]any, len(rec)+2)
	if up, ok := upstream.(map[string]any); ok {
		for k, v := range up {
			m[k] = v
		}
	}
	m["item"] = item
	m["index"] = index
	for k, v := range rec {
		if k == "item" || k == "index" {
			continue
		}
		if _, exists := m[k]; !exists {
			m[k] = v
		}
	}
	return m
}

// scheduleDelayed 在 d 之后把 out 异步投递给 n 的下游（独立队列续跑）。aux
// 取快照：主队列与异步续跑可能并发，不共享可变 map。异步分支的错误不再向上
// 冒（触发它的调用早已返回）。upstream 是产出 out 的上游数据包（数组下游在
// 拆包时用来带原字段）。
func (e *Engine) scheduleDelayed(n flowNode, out any, upstream any, d time.Duration, aux map[string]map[string]any) {
	if d < 0 {
		d = 0
	}
	snap := snapshotAux(aux)
	time.AfterFunc(d, func() {
		queue := []qEntry{}
		e.deliver(n, out, upstream, &queue, snap)
		_ = e.drain(queue, snap)
	})
}

// snapshotAux 深拷贝 aux（外层 + 每个内层 map），供异步续跑独立使用。
func snapshotAux(aux map[string]map[string]any) map[string]map[string]any {
	snap := make(map[string]map[string]any, len(aux))
	for k, inner := range aux {
		cp := make(map[string]any, len(inner))
		for kk, vv := range inner {
			cp[kk] = vv
		}
		snap[k] = cp
	}
	return snap
}

// popDelay 取出并摘除「延迟执行」的延迟标记（输出键 延迟秒）：返回等待时长。
// 非法值视为 0（立即异步放行）。数组输出没有延迟标记，直接返回 false。
func popDelay(out any) (time.Duration, bool) {
	m, ok := out.(map[string]any)
	if !ok {
		return 0, false
	}
	v, ok := m["delaySeconds"]
	if !ok {
		return 0, false
	}
	delete(m, "delaySeconds")
	switch x := v.(type) {
	case float64:
		return time.Duration(x * float64(time.Second)), true
	case int:
		return time.Duration(x) * time.Second, true
	case int64:
		return time.Duration(x) * time.Second, true
	default:
		return 0, true
	}
}

// ctxOf 组装一次节点执行上下文。
func ctxOf(n flowNode, packet any, aux map[string]map[string]any) NodeContext {
	return NodeContext{
		ID:     n.ID,
		Name:   n.Data.Node.Name,
		Values: n.Data.Values,
		Packet: packet,
		Aux:    aux,
	}
}

// deliver 把节点输出按边分发：辅助输入口（in:X，X≠data）存入 aux 并结束；
// 其余追加进主队列。Constant 节点预求值时 queue 为 nil，仅填充 aux。
// 数组输出走 deliverArray（整包就是数组本身）。upstream 是产出 out 的输入包，
// 数组拆包时用它带原字段。
type qEntry struct {
	nodeID string
	packet any
}

func (e *Engine) deliver(n flowNode, out any, upstream any, q *[]qEntry, aux map[string]map[string]any) {
	// 数组输出：数组就是数据流本身（读取「命中所有」/ 查询 EYE 的输出）。
	if arr, ok := out.([]any); ok {
		e.deliverArray(n, arr, upstream, q, aux)
		return
	}
	m, ok := out.(map[string]any)
	if !ok {
		return // 非 map 非数组的输出不下发
	}
	// 拆包分发（Foreach 节点）：把输出里的「数组」逐元素投递给走 out:items
	// 的出边。按「元素成组」排序——同一个元素的各下游边连续入队，而不是
	// 「先投完所有元素的某条边、再投下一条边」：外接比较值/常量值按目标
	// 节点记账（aux[target][port]），逐元素成组能保证每条记录的外接绑定在
	// 被下一条记录覆盖前就用掉，不会串值。
	// 元素包 = {item, index, 上游原字段...}；元素是 map（如会话活动表记录
	// 快照）时其字段同时平铺到包顶层（不覆盖上游已有键），下游的条件判断/
	// 写表/发提醒按未加前缀的字段名直接取值；item 键保留，前缀取法照旧可用。
	var itemEdges []flowEdge
	for _, ed := range e.outs[n.ID] {
		if strings.HasPrefix(ed.SourceHandle, "out:") && strings.TrimPrefix(ed.SourceHandle, "out:") == "items" {
			itemEdges = append(itemEdges, ed)
		}
	}
	if len(itemEdges) > 0 {
		items := arrayItems(m["items"])
		for i, it := range items {
			for _, ed := range itemEdges {
				if q != nil {
					*q = append(*q, qEntry{nodeID: ed.Target, packet: itemPacket(upstream, it, i)})
				}
			}
		}
	}
	for _, ed := range e.outs[n.ID] {
		var passAny any
		if ed.SourceHandle == "out" || ed.SourceHandle == "" {
			passAny = m
		} else if strings.HasPrefix(ed.SourceHandle, "out:") {
			route := strings.TrimPrefix(ed.SourceHandle, "out:")
			if route == "items" {
				continue // 已在上面按元素成组投递
			}
			v, ok := nilSafe(m[route])
			if !ok {
				continue // 条件判断未命中该路由
			}
			passAny = v
		} else {
			continue
		}
		mv, okm := passAny.(map[string]any)
		if !okm {
			continue
		}
		if port, ok := auxPort(ed.TargetHandle); ok && port != "data" {
			if aux[ed.Target] == nil {
				aux[ed.Target] = map[string]any{}
			}
			aux[ed.Target][port] = mv
			continue
		}
		if q != nil {
			*q = append(*q, qEntry{nodeID: ed.Target, packet: mv})
		}
	}
}

// deliverArray 分发数组输出：数组本身作为数据流下发。Foreach 函数节点的
// out:items 口逐元素拆包（元素包 = {item, index} + 元素字段平铺 + 上游 map
// 原字段）；out:all 与普通 out 口把整个数组原样传给下游（Foreach 容器 /
// 查询节点直接消费数组）。
func (e *Engine) deliverArray(n flowNode, arr []any, upstream any, q *[]qEntry, aux map[string]map[string]any) {
	var itemEdges []flowEdge
	for _, ed := range e.outs[n.ID] {
		if strings.HasPrefix(ed.SourceHandle, "out:") && strings.TrimPrefix(ed.SourceHandle, "out:") == "items" {
			itemEdges = append(itemEdges, ed)
		}
	}
	if len(itemEdges) > 0 {
		for i, it := range arr {
			for _, ed := range itemEdges {
				if q != nil {
					*q = append(*q, qEntry{nodeID: ed.Target, packet: itemPacket(upstream, it, i)})
				}
			}
		}
	}
	for _, ed := range e.outs[n.ID] {
		if strings.HasPrefix(ed.SourceHandle, "out:") {
			route := strings.TrimPrefix(ed.SourceHandle, "out:")
			if route == "items" {
				continue // 已按元素成组投递
			}
			if route != "all" {
				continue // 数组输出没有具名路由（除 all 透传）
			}
		}
		// out / out:all → 整个数组
		if port, ok := auxPort(ed.TargetHandle); ok && port != "data" {
			if aux[ed.Target] == nil {
				aux[ed.Target] = map[string]any{}
			}
			aux[ed.Target][port] = arr
			continue
		}
		if q != nil {
			*q = append(*q, qEntry{nodeID: ed.Target, packet: arr})
		}
	}
}

// boxStrings 把 []string 装箱成 []any（nil 安全）。
func boxStrings(arr []string) []any {
	out := make([]any, 0, len(arr))
	for _, s := range arr {
		out = append(out, s)
	}
	return out
}

// auxPort 从 targetHandle 提取辅助输入口名：in:X → (X, true)。
func auxPort(h string) (string, bool) {
	if !strings.HasPrefix(h, "in:") {
		return "", false
	}
	p := strings.TrimPrefix(h, "in:")
	if p == "" {
		return "", false
	}
	return p, true
}

func nilSafe(v any) (any, bool) {
	if v == nil {
		return nil, false
	}
	return v, true
}

// arrayItems 把任意形态的数组字段规整成 []any（nil 安全）：[]any 直接用，
// []string 装箱，其他类型视为空数组。
func arrayItems(v any) []any {
	switch x := v.(type) {
	case []any:
		return x
	case []string:
		out := make([]any, 0, len(x))
		for _, s := range x {
			out = append(out, s)
		}
		return out
	default:
		return nil
	}
}
