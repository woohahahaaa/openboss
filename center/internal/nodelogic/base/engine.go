package base

import (
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"
)

// ---------------------------------------------------------------------------
// 画布执行引擎
// ---------------------------------------------------------------------------

// flowNodeData 是节点 data 段在引擎视图的投影。
type flowNodeData struct {
	Node struct {
		ID   string `json:"id"`
		Name string `json:"name"`
		// Role / TriggerKind / PeriodParam：触发器容器的角色信息（容器把它
		// 对应的扫描节点定义整体带在 data.node 上，与函数节点同一套投影）。
		// role == "trigger" 标记触发器容器；triggerKind = "timer" | "event"；
		// periodParam = Timer 的周期参数名（缺省 periodSeconds）。
		Role        string `json:"role"`
		TriggerKind string `json:"triggerKind"`
		PeriodParam string `json:"periodParam"`
	} `json:"node"`
	Title       string   `json:"title"`
	CustomTitle string   `json:"customTitle"`
	Children    []string `json:"children"`
	ArrayField  string   `json:"arrayField"`
	// Role / TriggerKind / PeriodParam：容器 data 上直接携带的角色字段
	// （与 data.node 上的同名扫描字段二选一，引擎两处都认——前端把扫描定义
	// 挂在 data.node 上是主形态）。
	Role        string `json:"role"`
	TriggerKind string `json:"triggerKind"`
	PeriodParam string `json:"periodParam"`
	// BuiltinArray：端口节点专用——foreach 内置的「等待遍历的数组」输入口
	// （绿色、唯一、不可删）。引擎靠它区分「数组入口」（保持指向容器触发
	// 逐元素执行）与「常规输入口」（改写成直达成员，当变量/常量用）。
	BuiltinArray bool   `json:"builtinArray"`
	PortOf       string `json:"portOf"`
	// Values：画布配置值——一律按字面量取值。
	Values map[string]canvasValue `json:"values"`
	// Parent：成员归属的父容器 id（编组/容器内的节点才有）。
	Parent string `json:"parent"`
	// Deprecated：前端扫描发现该节点对应的函数已被删除（历史画布残留）。
	// 引擎构建时跳过该节点（连同它的边），链路其余部分照常执行。
	Deprecated bool `json:"deprecated"`
	// LoopKind：循环容器（仍是 foreach 家族的可执行容器盒）——数据进容器
	// 即跑一轮「循环体」；内部连回容器 = 下一轮；跳出条件/最大循环在容器
	// 入口判定（复用 Loop 节点实现），跳出时从内置「跳出」口下发。
	LoopKind bool `json:"loopKind"`
	// DataPort / BreakPort / RepeatPort：端口节点专用标记——循环容器的内置
	// 「数据」输入口、「跳出」输出口与「下一轮」输出口。循环体出口接到
	// 「下一轮」口 = 下一轮（与「target=容器」的回环边同义）；端口只是画布上
	// 的可视接口，成员 → 端口的内边在边图上不形成环。
	DataPort   bool `json:"dataPort"`
	BreakPort  bool `json:"breakPort"`
	RepeatPort bool `json:"repeatPort"`
}

// canvasValue 是画布参数值的读取形态：字符串原样；数字/布尔/对象等非字符串
// 值收成其 JSON 文本——手改画布写了个怪值，也不该让整张画布解析失败。
type canvasValue string

func (v *canvasValue) UnmarshalJSON(b []byte) error {
	s := strings.TrimSpace(string(b))
	if s == "" || s == "null" {
		*v = ""
		return nil
	}
	if s[0] == '"' {
		var str string
		if err := json.Unmarshal(b, &str); err != nil {
			return err
		}
		*v = canvasValue(str)
		return nil
	}
	*v = canvasValue(s)
	return nil
}

// resolveValues 组装一次节点执行的参数表（一律取字面量文本）。返回的表是
// 执行期一次性副本。
func (e *Engine) resolveValues(n flowNode) map[string]string {
	vals := make(map[string]string, len(n.Data.Values))
	for name, v := range n.Data.Values {
		vals[name] = string(v)
	}
	return vals
}

// paramText 取单个参数的字面量值（Timers / timerTriggers 这类没有执行上下文
// 的读取点用）。
func (e *Engine) paramText(n flowNode, name string) string {
	return string(n.Data.Values[name])
}

// flowNode 是画布节点在引擎视图的最小投影（浏览器 persistFlow 的字段）。
// 两种节点：function（扫描出来的节点函数）与 foreach（可执行容器——像编组
// 一样把一个「逐条处理」的子流程装在里面，数组从容器进入，内部节点按元素
// 各跑一遍）。
type flowNode struct {
	ID   string       `json:"id"`
	Type string       `json:"type"`
	Data flowNodeData `json:"data"`
}

// isContainer 报告该节点是否为可执行容器（Foreach 容器；循环容器是它的分支）。
func (n flowNode) isContainer() bool { return n.Type == "foreach" }

// isLoop 报告该容器是否为「循环容器」（数据进 = 跑一轮，连回 = 下一轮）。
func (n flowNode) isLoop() bool { return n.Type == "foreach" && n.Data.LoopKind }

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

// triggerKind 报告节点的触发器种类（"" = 非触发器），引擎按角色识别、不认名字：
//   - 触发器容器：容器（type=foreach）携带扫描定义 data.node，role == "trigger"
//     （或直接挂在 data.role 上），种类取自 triggerKind；
//   - 旧画布兜底（只在引擎内部）：函数节点按历史名字 EyeEvent / Eye Event /
//     Timer 认领。存档缺功能标记时会被备份重建，这层 alias 不是长期契约。
func (n flowNode) triggerKind() string {
	if n.isContainer() {
		role := n.Data.Node.Role
		if strings.TrimSpace(role) == "" {
			role = n.Data.Role
		}
		if strings.TrimSpace(role) != "trigger" {
			return ""
		}
		kind := n.Data.Node.TriggerKind
		if strings.TrimSpace(kind) == "" {
			kind = n.Data.TriggerKind
		}
		return strings.TrimSpace(kind)
	}
	switch n.Data.Node.Name {
	case "EyeEvent", "Eye Event":
		return "event"
	case "Timer":
		return "timer"
	}
	return ""
}

// isTrigger 报告节点是否为触发器（触发器容器或旧画布的历史触发头）。
func (n flowNode) isTrigger() bool { return n.triggerKind() != "" }

// periodParamName 取 Timer 触发器的周期参数名（扫描定义的 periodParam；
// 缺省 periodSeconds）。
func (n flowNode) periodParamName() string {
	for _, name := range []string{n.Data.Node.PeriodParam, n.Data.PeriodParam} {
		if s := strings.TrimSpace(name); s != "" {
			return s
		}
	}
	return "periodSeconds"
}

// readsContextPacket 报告节点是否读取本次运行的上下文包：Eye Event Info 是
// 唯一能读到事件包的节点类型（只读、不改变包的内容）。
func readsContextPacket(n flowNode) bool { return n.Data.Node.Name == "Eye Event Info" }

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
	// all：全量节点表（含编组、端口节点、已废弃节点）——跨组边解析要
	// 查端口节点与容器归属。
	all map[string]flowNode
	// collectEdges：成员 → foreach 输出端口的内边（源为成员节点）。运行期成员
	// 产出到达输出端口时，按「容器 + 端口」把值收集起来，遍历结束后聚合成数组
	// 一次性发往下游（gout:<portId>）。
	collectEdges map[string][]flowEdge
	// collectAt：输出端口 id → 所属容器 id。
	collectAt map[string]string
	// loopBreakEdges：循环容器 id → 「跳出」口的出边（门槛判定跳出时直接下发）。
	loopBreakEdges map[string][]flowEdge
	// groupChildren：编组 id → 成员 id。容器里的只读复合节点（嵌套编组）在
	// 根判定时递归展开，成员照常按元素执行。
	groupChildren map[string][]string
	// skipped 构建时被跳过的节点（已废弃：对应函数已被删除）的标签，
	// 供宿主上报「画布里有残留节点」。
	skipped []string
}

// Deprecated 列出构建时被跳过的已废弃节点（人类可读标签）。
func (e *Engine) Deprecated() []string { return e.skipped }

// ErrCycle：画布存在非法自循环链路（环上的边前端已标红），引擎拒绝构建。
var ErrCycle = errors.New("画布存在非法自循环链路（连线已标红）")

// NewEngine 解析 flow 文档 JSON；仅保留 type=function 的可执行节点。
// 编组（group）与端口（group-input/group-output）节点本身不可执行，但跨组
// 边（组卡片上的 gin:<portId> / gout:<portId> 口）在这里解析成「外部节点 ↔
// 组内成员」的直达边——编组在引擎眼里等价于把线直接连到成员上。
// Deprecated 标记的节点（对应函数已被删除的历史残留）连同它的边一起跳过。
func NewEngine(flowJSON []byte, runner NodeRunner) (*Engine, error) {
	if runner == nil {
		return nil, fmt.Errorf("节点引擎缺少节点分派表")
	}
	var doc flowDoc
	if err := json.Unmarshal(flowJSON, &doc); err != nil {
		return nil, fmt.Errorf("节点引擎解析画布: %w", err)
	}
	// 全量节点表（含 group 与端口节点）：解析跨组边时需要查端口节点的归属。
	all := make(map[string]flowNode, len(doc.Nodes))
	for _, n := range doc.Nodes {
		all[n.ID] = n
	}
	e := &Engine{
		nodes:          map[string]flowNode{},
		outs:           map[string][]flowEdge{},
		all:            all,
		collectEdges:   map[string][]flowEdge{},
		collectAt:      map[string]string{},
		loopBreakEdges: map[string][]flowEdge{},
		groupChildren:  map[string][]string{},
		runner:         runner,
	}
	for _, n := range doc.Nodes {
		if n.Type == "group" {
			// 只读复合节点：记下成员表，容器根判定时递归展开（编组本身不可执行）。
			e.groupChildren[n.ID] = n.Data.Children
			continue
		}
		if n.Type == "foreach" {
			// 可执行容器：参与执行，但没有节点函数（由引擎展开逐条执行）。
			e.nodes[n.ID] = n
			continue
		}
		if n.Type != "function" || n.Data.Node.Name == "" {
			continue
		}
		if n.Data.Deprecated {
			e.skipped = append(e.skipped, n.label())
			continue
		}
		e.nodes[n.ID] = n
	}
	// 构建出边表。跨组边（source/target 是组卡片 + gin:/gout: 口）先解析成
	// 直达成员的边，再走与普通边相同的「两端都可执行才保留」判定。
	// 先标记 foreach 的输出端口：成员 → 输出端口 的内边是「聚合收集点」。
	// 循环容器的输出是逐轮透传（不是聚合成数组），端口由下面的出边解析改写。
	for id, n := range all {
		if n.Type != "group-output" {
			continue
		}
		containerID := n.Data.PortOf
		if containerID == "" {
			continue
		}
		// 触发器容器的输出口与普通编组同义（成员直达），不参与 foreach 的
		// 每轮聚合——工作流每次点火只跑一遍。
		if c, ok := all[containerID]; ok && c.Type == "foreach" && !c.Data.LoopKind && !c.isTrigger() {
			e.collectAt[id] = containerID
		}
	}
	addEdge := func(ed flowEdge) {
		if _, sok := e.nodes[ed.Source]; !sok {
			return
		}
		if _, tok := e.nodes[ed.Target]; !tok {
			return
		}
		e.outs[ed.Source] = append(e.outs[ed.Source], ed)
	}
	// 端口边（组 / 容器的 gin/gout）解析：改写出来的边可能还挂在另一个端口上
	// （嵌套编组：组出口 → 组入口、循环透传 → 组入口），放进待办队列迭代到稳定。
	// 每条边最多两端各解析一次（每次改写把组卡片端点换成成员端点），必然收敛。
	pending := make([]flowEdge, 0, len(doc.Edges))
	pending = append(pending, doc.Edges...)
	for len(pending) > 0 {
		ed := pending[0]
		pending = pending[1:]
		src, sok := all[ed.Source]
		tgt, tok := all[ed.Target]
		// foreach 输出端口：成员 → 输出端口的内边 = 聚合收集点（运行期按轮把
		// 值收起来，遍历结束后以数组一次性发出），不当作普通边下发。
		if _, isOutPort := e.collectAt[ed.Target]; isOutPort {
			e.collectEdges[ed.Source] = append(e.collectEdges[ed.Source], ed)
			continue
		}
		switch {
		case sok && src.Type == "group" && strings.HasPrefix(ed.SourceHandle, "gout:"):
			// 组出口：外部边挂在组卡片的 gout:<portId> 口上。找到「成员 → 该
			// 输出端口」的内部边，把外部边改写成从成员直接出发。
			portID := strings.TrimPrefix(ed.SourceHandle, "gout:")
			for _, inner := range doc.Edges {
				if inner.Target != portID {
					continue
				}
				pending = append(pending, flowEdge{Source: inner.Source, SourceHandle: inner.SourceHandle, Target: ed.Target, TargetHandle: ed.TargetHandle})
			}
		case sok && src.Type == "foreach" && strings.HasPrefix(ed.SourceHandle, "gout:"):
			portID := strings.TrimPrefix(ed.SourceHandle, "gout:")
			if src.Data.LoopKind {
				if all[portID].Data.BreakPort {
					// 内置「跳出」口：保持 source=容器，门槛判定跳出时由
					// runLoopContainer 下发（没有成员内边可改写）。
					addEdge(ed)
					e.loopBreakEdges[src.ID] = append(e.loopBreakEdges[src.ID], ed)
				} else {
					// 普通输出口：逐轮透传——改写成「成员 → 外部」直达边。
					for _, inner := range doc.Edges {
						if inner.Target != portID {
							continue
						}
						pending = append(pending, flowEdge{Source: inner.Source, SourceHandle: inner.SourceHandle, Target: ed.Target, TargetHandle: ed.TargetHandle})
					}
				}
			} else if src.isTrigger() {
				// 触发器容器的输出口与普通编组同义：改写成「成员 → 外部」
				// 直达边（不是 foreach 的每轮聚合——触发器每次点火跑一遍）。
				for _, inner := range doc.Edges {
					if inner.Target != portID {
						continue
					}
					pending = append(pending, flowEdge{Source: inner.Source, SourceHandle: inner.SourceHandle, Target: ed.Target, TargetHandle: ed.TargetHandle})
				}
			} else {
				// 容器输出口：聚合口。保持 source=容器（flush 时按端口把聚合数组
				// 发出），此处不做成员直连。
				addEdge(ed)
			}
		case tok && tgt.Type == "group" && strings.HasPrefix(ed.TargetHandle, "gin:"):
			// 组入口：外部边打进组卡片的 gin:<portId> 口。找到「该输入端口 →
			// 成员」的内部边，把外部边改写成直达成员。
			portID := strings.TrimPrefix(ed.TargetHandle, "gin:")
			for _, inner := range doc.Edges {
				if inner.Source != portID {
					continue
				}
				pending = append(pending, flowEdge{Source: ed.Source, SourceHandle: ed.SourceHandle, Target: inner.Target, TargetHandle: inner.TargetHandle})
			}
		case tok && tgt.Type == "foreach" && strings.HasPrefix(ed.TargetHandle, "gin:"):
			portID := strings.TrimPrefix(ed.TargetHandle, "gin:")
			if all[portID].Data.BuiltinArray || all[portID].Data.DataPort {
				// 内置「等待遍历的数组」口 / 循环容器的「数据」口：保持指向容器
				// —— 收包即逐元素执行 / 跑一轮循环体。
				addEdge(ed)
			} else {
				// 常规输入口（变量/常量）：改写成直达成员（与组入口同规则）。
				for _, inner := range doc.Edges {
					if inner.Source != portID {
						continue
					}
					pending = append(pending, flowEdge{Source: ed.Source, SourceHandle: ed.SourceHandle, Target: inner.Target, TargetHandle: inner.TargetHandle})
				}
			}
		case tok && tgt.Type == "group-output" && tgt.Data.RepeatPort:
			// 循环容器的「下一轮」输出口：成员 → 该端口的内边改写成
			// 「成员 → 容器」（与 target=容器的回环边同义）。端口只是画布上的
			// 可视接口——回边不再指回容器输入口，边图上不会形成环。
			if owner, ok := all[tgt.Data.PortOf]; ok && owner.isLoop() {
				addEdge(flowEdge{Source: ed.Source, SourceHandle: ed.SourceHandle, Target: owner.ID, TargetHandle: "in:data"})
			}
		default:
			addEdge(ed)
		}
	}
	// 硬校验：非法自循环链路（环上的边）直接拒绝构建、不上链执行。两套口径：
	//   · 画布原图（findRawCycle）：与前端标红同一口径（全部节点/边）——分支
	//     卡片之间的跨卡回接在原图上就是环，执行图解析后却看不见；
	//   · 执行图（findCycle）：跨组边解析成成员直达边后的真实执行路径。
	// 两套都过，才允许构建。
	if cycle := findRawCycle(doc); len(cycle) > 0 {
		return nil, fmt.Errorf("%w：%s", ErrCycle, strings.Join(cycle, " → "))
	}
	if cycle := e.findCycle(); len(cycle) > 0 {
		return nil, fmt.Errorf("%w：%s", ErrCycle, strings.Join(cycle, " → "))
	}
	return e, nil
}

// findRawCycle 在画布原图上找环（与前端 cycle-check 同一口径：全部节点、全部
// 边，已废弃节点不参与；编组卡片与端口节点都是图上的普通节点）。执行图会把
// 跨组边解析成成员直达边，卡片之间的结构性环只在原图上可见——前端标红的
// 就是这些环，引擎在这里对齐同一判定。
func findRawCycle(doc flowDoc) []string {
	const (
		white = 0
		gray  = 1
		black = 2
	)
	alive := make(map[string]flowNode, len(doc.Nodes))
	for _, n := range doc.Nodes {
		if n.Data.Deprecated {
			continue
		}
		alive[n.ID] = n
	}
	adj := make(map[string][]string, len(alive))
	for _, ed := range doc.Edges {
		if _, ok := alive[ed.Source]; !ok {
			continue
		}
		if _, ok := alive[ed.Target]; !ok {
			continue
		}
		adj[ed.Source] = append(adj[ed.Source], ed.Target)
	}
	color := make(map[string]int, len(alive))
	var stack []string
	var cycle []string
	var dfs func(id string) bool
	dfs = func(id string) bool {
		color[id] = gray
		stack = append(stack, id)
		for _, w := range adj[id] {
			switch color[w] {
			case gray:
				for i := len(stack) - 1; i >= 0; i-- {
					if stack[i] == w {
						cycle = append(append([]string{}, stack[i:]...), w)
						return true
					}
				}
			case white:
				if dfs(w) {
					return true
				}
			}
		}
		stack = stack[:len(stack)-1]
		color[id] = black
		return false
	}
	for id := range alive {
		if color[id] == white && dfs(id) {
			labels := make([]string, 0, len(cycle))
			for _, cid := range cycle {
				labels = append(labels, rawLabel(alive[cid]))
			}
			return labels
		}
	}
	return nil
}

// rawLabel：画布原图上的可读标签——编组/端口节点没有 data.node，用自定义
// 标题/初始标题/归属兜底，保证报错信息里环上的节点看得懂。
func rawLabel(n flowNode) string {
	if l := n.label(); l != "" {
		return l
	}
	if n.Data.CustomTitle != "" {
		return n.Data.CustomTitle
	}
	if n.Data.Title != "" {
		return n.Data.Title
	}
	if n.Data.PortOf != "" {
		return n.Data.PortOf + " 端口"
	}
	return n.ID
}

// findCycle 在可执行图上找环（DFS 三色标记）；返回环上节点的可读标签
// （找不到返回 nil）。节点遍历按 doc 顺序不可得，这里按 map 遍历——只影响
// 报错里环的起点，不影响判定。
func (e *Engine) findCycle() []string {
	const (
		white = 0
		gray  = 1
		black = 2
	)
	color := make(map[string]int, len(e.nodes))
	var stack []string
	var cycle []string
	var dfs func(id string) bool
	dfs = func(id string) bool {
		color[id] = gray
		stack = append(stack, id)
		for _, ed := range e.outs[id] {
			switch color[ed.Target] {
			case gray:
				for i := len(stack) - 1; i >= 0; i-- {
					if stack[i] == ed.Target {
						cycle = append(append([]string{}, stack[i:]...), ed.Target)
						return true
					}
				}
			case white:
				if dfs(ed.Target) {
					return true
				}
			}
		}
		stack = stack[:len(stack)-1]
		color[id] = black
		return false
	}
	for id := range e.nodes {
		if color[id] == white && dfs(id) {
			labels := make([]string, 0, len(cycle))
			for _, cid := range cycle {
				labels = append(labels, e.nodes[cid].label())
			}
			return labels
		}
	}
	return nil
}

// triggerScopes 列出指定种类的全部触发器节点（触发器容器 + 旧画布的历史触发
// 头），排序稳定。多个同类触发器互不冲突：每个都各自起跑自己的整条工作流。
func (e *Engine) triggerScopes(kind string) []string {
	ids := make([]string, 0, len(e.nodes))
	for id := range e.nodes {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	out := []string{}
	for _, id := range ids {
		if e.nodes[id].triggerKind() == kind {
			out = append(out, id)
		}
	}
	return out
}

// TimerSpec 描述画布上一个可自计时的 Timer 触发器：节点 ID + 周期秒
// （触发器容器或旧画布的 Timer 触发头）。
type TimerSpec struct {
	ID        string
	PeriodSec int
}

// timerPeriodSec 取 Timer 触发器的周期秒（<=0 = 未配置/非法）。周期参数名由
// 节点定义给出（periodParam，缺省 periodSeconds），值取容器/节点的配置。
func (e *Engine) timerPeriodSec(n flowNode) int {
	sec, err := strconv.Atoi(strings.TrimSpace(e.paramText(n, n.periodParamName())))
	if err != nil || sec <= 0 {
		return 0
	}
	return sec
}

// Timers 列出画布上全部 Timer 触发器及其周期（按角色识别），供外部 ticker
// 按周期驱动（触发器自计时：引擎本身无定时器，由宿主以 RunTimer 周期调用）。
func (e *Engine) Timers() []TimerSpec {
	out := make([]TimerSpec, 0, 2)
	for _, id := range e.triggerScopes("timer") {
		n := e.nodes[id]
		if sec := e.timerPeriodSec(n); sec > 0 {
			out = append(out, TimerSpec{ID: id, PeriodSec: sec})
		}
	}
	return out
}

// RunTimer 点火一个 Timer 触发器（自计时的触发入口：宿主 ticker 到期调用）。
// 触发器容器：运行容器内部的根成员，不给下游任何业务字段——不产生假数据，
// 节点拿不到包时按各自语义处理空包。旧画布的 Timer 触发头照旧从它起跑。
func (e *Engine) RunTimer(id string, packet map[string]any) error {
	n, ok := e.nodes[id]
	if !ok || n.triggerKind() != "timer" {
		return fmt.Errorf("节点 %s 不是 Timer 触发器", id)
	}
	if n.isContainer() {
		return e.runTriggerScope(n, nil)
	}
	if packet == nil {
		packet = map[string]any{}
	}
	return e.runFrom(id, packet)
}

// HasTimerPeriod 报告画布是否携带指定周期（秒）的 Timer 触发器，供 app 层
// 装配判断（触发器自计时接管 poller 驱动）。
func (e *Engine) HasTimerPeriod(sec string) bool {
	want, err := strconv.Atoi(strings.TrimSpace(sec))
	if err != nil {
		return false
	}
	for _, t := range e.Timers() {
		if t.PeriodSec == want {
			return true
		}
	}
	return false
}

// LegacyProgressCanvas reports whether any node config still references the
// retired progress fields (sinceProgressAnchorSec / ProgressAnchorAt). While
// true, the app keeps the hardcoded progress-reminder scan in charge so the
// old canvas (which can no longer read those fields) does not silently stop
// sending reminders before it is rebuilt from the new default.
func (e *Engine) LegacyProgressCanvas() bool {
	for _, n := range e.nodes {
		for _, v := range e.resolveValues(n) {
			if strings.Contains(v, "sinceProgressAnchorSec") || strings.Contains(v, "ProgressAnchorAt") {
				return true
			}
		}
	}
	return false
}

// Run 执行一次 EYE 事件：点火每个 Eye Event 触发器——事件包作为该次运行的
// 上下文包，交给 Scope 内的 Eye Event Info 节点输出（容器内其它成员拿到的是
// 空包，投递即执行）。画布上放多个事件触发器时各自独立起跑，互不冲突；一个
// 失败不影响其余。不在任何触发器内的工作流不执行（顶层散节点不是根）。
func (e *Engine) Run(event map[string]any) error {
	starts := e.triggerScopes("event")
	if len(starts) == 0 {
		return fmt.Errorf("画布缺少 Eye Event 触发器")
	}
	var errs []string
	for _, s := range starts {
		n := e.nodes[s]
		var err error
		if n.isContainer() {
			err = e.runTriggerScope(n, event)
		} else {
			err = e.runFrom(s, event)
		}
		if err != nil {
			errs = append(errs, err.Error())
		}
	}
	if len(errs) > 0 {
		return fmt.Errorf("%s", strings.Join(errs, "; "))
	}
	return nil
}

// runTimerScopes 点火指定周期（秒）的全部 Timer 触发器，汇总错误（单个失败
// 不中断其它）。触发器容器以空上下文点火（不产生假数据）；旧画布的 Timer
// 触发头照旧从它起跑。
func (e *Engine) runTimerScopes(periodSec int, packet map[string]any, missing string) error {
	starts := []string{}
	for _, id := range e.triggerScopes("timer") {
		if e.timerPeriodSec(e.nodes[id]) == periodSec {
			starts = append(starts, id)
		}
	}
	if len(starts) == 0 {
		return fmt.Errorf("%s", missing)
	}
	var errs []string
	for _, s := range starts {
		n := e.nodes[s]
		var err error
		if n.isContainer() {
			err = e.runTriggerScope(n, nil)
		} else {
			p := packet
			if p == nil {
				p = map[string]any{}
			}
			err = e.runFrom(s, p)
		}
		if err != nil {
			errs = append(errs, err.Error())
		}
	}
	if len(errs) > 0 {
		return fmt.Errorf("%s", strings.Join(errs, "; "))
	}
	return nil
}

// RunPoll 执行一次扫表周期（入口3）：对一个 session 的数据包从每个
// Timer(periodSeconds=1) 触发器起跑（调用方逐 session 调用）。
func (e *Engine) RunPoll(packet map[string]any) error {
	return e.runTimerScopes(1, packet, "画布缺少 Timer(periodSeconds=1) 扫表入口")
}

// RunPollResult 执行一次轮询结果处理（入口2）：从一个空触发包（投递即执行
// 信号）从每个 Timer(periodSeconds=30) 触发器起跑。
func (e *Engine) RunPollResult(packet map[string]any) error {
	return e.runTimerScopes(30, packet, "画布缺少 Timer(periodSeconds=30) 轮询入口")
}

// runFrom 从指定节点开始执行整条链。「投递即执行信号」：引擎把数据包投到
// 节点的输入口这个动作就是执行——包内容有没有业务字段由节点自己判，触发
// （旧画布的 Timer 触发头）输出的空触发拍同样驱动下游。辅助输入口
// （in:比较值 / in:常量值 / in:匹配值 等非 data 口）收到的数据包不触发节点
// 执行，只暂存在 aux 供节点取值。
func (e *Engine) runFrom(start string, event map[string]any) error {
	if ActiveRuntime() == nil {
		return fmt.Errorf("节点引擎未装配 runtime")
	}
	aux := map[string]map[string]any{}
	rs := newRunState()
	if err := e.preEvalConstants(aux, rs); err != nil {
		return err
	}
	queue := []qEntry{{nodeID: start, packet: event}}
	if err := e.drain(queue, aux, rs); err != nil {
		return err
	}
	// 遍历结束后把 foreach 输出口收集的每轮值聚合成数组，发往下游。
	return e.flush(aux, rs)
}

// runTriggerScope 点火一个触发器容器：运行容器内部的根成员（没有被同容器
// 其它成员数据边指向的成员，见 containerRoots）。event 是本次运行的上下文
// 包（Eye Event 触发器的数据包；Timer 触发时为空）——它只交给 Scope 内的
// Eye Event Info 节点，不塞给每个成员；成员拿到的是空包（投递即执行信号），
// 按各自语义处理。
func (e *Engine) runTriggerScope(c flowNode, event map[string]any) error {
	if ActiveRuntime() == nil {
		return fmt.Errorf("节点引擎未装配 runtime")
	}
	aux := map[string]map[string]any{}
	rs := newRunState()
	rs.contextPacket = event
	if err := e.preEvalConstants(aux, rs); err != nil {
		return err
	}
	queue := []qEntry{}
	for _, r := range e.containerRoots(c) {
		queue = append(queue, qEntry{nodeID: r})
	}
	if err := e.drain(queue, aux, rs); err != nil {
		return err
	}
	return e.flush(aux, rs)
}

// preEvalConstants 求值所有数据源节点（Constant）：它们不挂在主链上，是
// 外接输入口的值来源，每次执行前先算好并沿连线送达。
func (e *Engine) preEvalConstants(aux map[string]map[string]any, rs *runState) error {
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
		out, err := e.runner(e.ctxOf(n, nil, aux))
		if err != nil {
			return fmt.Errorf("节点 %s(%s) 执行: %w", n.ID, n.Data.Node.Name, err)
		}
		e.deliver(n, out, nil, nil, aux, rs)
	}
	return nil
}

// runState 是一次整链执行的运行期状态：foreach 输出口的聚合收集
// （容器 id → 输出端口 id → 每轮收集到的值，按到达顺序），以及本次运行的
// 上下文包（Eye Event 触发器的事件数据包——只交给 Eye Event Info 节点）。
type runState struct {
	collected     map[string]map[string][]any
	contextPacket map[string]any
}

func newRunState() *runState {
	return &runState{collected: map[string]map[string][]any{}}
}

// flush 把 foreach 输出口收集到的每轮值聚合成数组，一次性发往下游（gout:<portId>）。
// 聚合数组可能再驱动下游的 foreach 容器，循环到没有新的收集为止。
func (e *Engine) flush(aux map[string]map[string]any, rs *runState) error {
	for len(rs.collected) > 0 {
		pending := rs.collected
		rs.collected = map[string]map[string][]any{}
		cids := make([]string, 0, len(pending))
		for cid := range pending {
			cids = append(cids, cid)
		}
		sort.Strings(cids)
		for _, cid := range cids {
			c, ok := e.nodes[cid]
			if !ok || !c.isContainer() {
				continue
			}
			portIDs := make([]string, 0, len(pending[cid]))
			for pid := range pending[cid] {
				portIDs = append(portIDs, pid)
			}
			sort.Strings(portIDs)
			for _, pid := range portIDs {
				vals := pending[cid][pid]
				arr := make([]any, 0, len(vals))
				arr = append(arr, vals...)
				q := []qEntry{}
				e.deliverHandle(c, arr, "gout:"+pid, &q, aux, rs)
				if err := e.drain(q, aux, rs); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// drain 执行主队列直到排空。Delay 节点的输出带延迟标记（delaySeconds）时，
// 本包的下游投递被挂起指定秒数后异步续跑（独立队列），不阻塞本队列——
// 循环支线靠它实现「睡 N 秒再查一次」的节奏，画布上的回环边由此不会死循环
// 占用当前执行。
func (e *Engine) drain(queue []qEntry, aux map[string]map[string]any, rs *runState) error {
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		n := e.nodes[cur.nodeID]
		if n.isContainer() {
			if n.isTrigger() {
				// 触发器容器只能由触发器机制点火（Timer 到期 / 事件到达），
				// 普通数据边到达容器不执行——触发器不嵌套，Scope 成员由点火
				// 入口用容器根展开。
				continue
			}
			// 可执行容器：foreach 按元素各跑一遍；循环容器按门槛跑循环体。
			if n.isLoop() {
				if err := e.runLoopContainer(n, cur.packet, &queue, aux, rs); err != nil {
					return err
				}
				continue
			}
			if err := e.runContainer(n, cur.packet, &queue, aux, rs); err != nil {
				return err
			}
			continue
		}
		ctx := e.ctxOf(n, cur.packet, aux)
		if ctx.Packet == nil && rs != nil && rs.contextPacket != nil && readsContextPacket(n) {
			// 事件触发运行：上下文包（事件数据包）只投给 Eye Event Info。
			ctx.Packet = rs.contextPacket
		}
		out, err := e.runner(ctx)
		if err != nil {
			return fmt.Errorf("节点 %s(%s) 执行: %w", n.ID, n.Data.Node.Name, err)
		}
		if d, ok := popDelay(out); ok {
			e.scheduleDelayed(n, out, cur.packet, d, aux)
			continue
		}
		e.deliver(n, out, cur.packet, &queue, aux, rs)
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
// 容器本身只是「分发口」：把每个元素投给内部根成员（该写表写表、该发提醒
// 发提醒）。输出侧没有默认口——成员产出到手动输出端口的值按轮聚合，遍历
// 结束后由 flush 以数组形式发往下游。
func (e *Engine) runContainer(c flowNode, packet any, q *[]qEntry, aux map[string]map[string]any, rs *runState) error {
	roots := e.containerRoots(c)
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

// containerRoots 求一个容器的内部根成员：没有被同容器其它成员「数据边」指向
// 的直属成员。外接值边（in:比较值 等非 data 口）只是取值，不构成数据流入口
// ——被外接值喂养的成员照样是根，它自己需要接收元素包。产出外接值的根先跑、
// 消费的根后跑；同类内按 ID 稳定排序。
func (e *Engine) containerRoots(c flowNode) []string {
	inner := map[string]bool{}
	// 嵌套只读编组（复合节点）的成员递归展开：容器里放编组时，编组成员照常
	// 参与逐元素执行与根判定（编组本身不可执行，只是结构）。
	var addInner func(ids []string)
	addInner = func(ids []string) {
		for _, id := range ids {
			if id == "" || id == c.ID {
				continue
			}
			if _, ok := e.nodes[id]; ok {
				inner[id] = true
				continue
			}
			if kids, ok := e.groupChildren[id]; ok {
				addInner(kids)
			}
		}
	}
	addInner(c.Data.Children)
	if len(inner) == 0 {
		return nil
	}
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
	sort.Slice(roots, func(i, j int) bool {
		ai, aj := hasAuxIncoming[roots[i]], hasAuxIncoming[roots[j]]
		if ai != aj {
			return !ai
		}
		return roots[i] < roots[j]
	})
	return roots
}

// runLoopContainer 展开一个循环容器：门槛（跳出条件 / 最大循环，复用 Loop
// 节点实现）在容器入口判定。不跳出 → 把「本轮包」（loopCount+1）投给内部根
// 成员跑一轮循环体；跳出 → 把当前包从内置「跳出」口发往下游。
// 循环体跑完后，链路若把包连回容器（一条 target=容器的边），即代表下一轮，
// 引擎会再次进这里判门槛。
func (e *Engine) runLoopContainer(c flowNode, packet any, q *[]qEntry, aux map[string]map[string]any, rs *runState) error {
	out, err := e.runner(NodeContext{ID: c.ID, Name: "Loop", Values: e.resolveValues(c), Packet: packet})
	if err != nil {
		return fmt.Errorf("循环容器 %s 门槛执行: %w", c.label(), err)
	}
	m, _ := out.(map[string]any)
	if m == nil {
		return nil
	}
	if cont, ok := m["continue"]; ok && cont != nil {
		for _, r := range e.containerRoots(c) {
			if q != nil {
				*q = append(*q, qEntry{nodeID: r, packet: cont})
			}
		}
		return nil
	}
	bp, _ := m["break"]
	if bp == nil {
		return nil
	}
	for _, ed := range e.loopBreakEdges[c.ID] {
		if port, ok := auxPort(ed.TargetHandle); ok && port != "data" {
			if aux[ed.Target] == nil {
				aux[ed.Target] = map[string]any{}
			}
			aux[ed.Target][port] = bp
			continue
		}
		if q != nil {
			*q = append(*q, qEntry{nodeID: ed.Target, packet: bp})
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
		rs := newRunState()
		e.deliver(n, out, upstream, &queue, snap, rs)
		if err := e.drain(queue, snap, rs); err != nil {
			// 异步续跑的错误无处向上冒（触发它的调用早已返回），经全局
			// 错误上报出口暴露出来，而不是无声吞掉。
			ReportEngineError(fmt.Sprintf("延迟分支执行失败（%s）：%v", n.label(), err))
			return
		}
		if err := e.flush(snap, rs); err != nil {
			ReportEngineError(fmt.Sprintf("延迟分支输出聚合失败（%s）：%v", n.label(), err))
		}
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

// ctxOf 组装一次节点执行上下文。参数值一律按字面量取，
// 只为本次执行构造副本，画布数据（data.values）永不被改写。
func (e *Engine) ctxOf(n flowNode, packet any, aux map[string]map[string]any) NodeContext {
	return NodeContext{
		ID:     n.ID,
		Name:   n.Data.Node.Name,
		Values: e.resolveValues(n),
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

func (e *Engine) deliver(n flowNode, out any, upstream any, q *[]qEntry, aux map[string]map[string]any, rs *runState) {
	// foreach 输出口聚合：把本节点产出按「容器 + 端口」收集起来（每轮一份），
	// 遍历结束后由 flush 聚合成数组一次性下发。
	e.collect(n, out, rs)
	// 数组输出：数组就是数据流本身（读取「命中所有」/ 查询 EYE 的输出）。
	if arr, ok := out.([]any); ok {
		e.deliverArray(n, arr, upstream, q, aux, rs)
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
		// out / out:all 整包透传；out:items 已在上面按元素拆包。gout:<portId>
		// 是容器聚合输出口的句柄——只由 flush 发数组，这里不参与透传。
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
func (e *Engine) deliverArray(n flowNode, arr []any, upstream any, q *[]qEntry, aux map[string]map[string]any, rs *runState) {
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

// collect 把节点产出收集到 foreach 输出口：collectEdges 记录「成员 → 容器
// 输出端口」的内边，按边上的分路句柄取对应值（out / out:xxx）。
func (e *Engine) collect(n flowNode, out any, rs *runState) {
	if rs == nil {
		return
	}
	for _, ed := range e.collectEdges[n.ID] {
		cid := e.collectAt[ed.Target]
		if cid == "" {
			continue
		}
		val, ok := collectValue(out, ed.SourceHandle)
		if !ok {
			continue
		}
		if rs.collected[cid] == nil {
			rs.collected[cid] = map[string][]any{}
		}
		rs.collected[cid][ed.Target] = append(rs.collected[cid][ed.Target], val)
	}
}

// collectValue 按分路句柄取本次要收集的值：out / 空 = 整包；out:<route> =
// 具名路由值（条件未命中则没有值可收）。
func collectValue(out any, handle string) (any, bool) {
	if handle == "" || handle == "out" {
		return out, true
	}
	if !strings.HasPrefix(handle, "out:") {
		return nil, false
	}
	route := strings.TrimPrefix(handle, "out:")
	m, ok := out.(map[string]any)
	if !ok {
		return nil, false
	}
	return nilSafe(m[route])
}

// deliverHandle 只把 out 发到 n 的指定句柄出边（如容器聚合口的 gout:<portId>）。
// 数组包直接作为数据流下发（下游容器/查询节点消费；aux 口存值）。
func (e *Engine) deliverHandle(n flowNode, out any, handle string, q *[]qEntry, aux map[string]map[string]any, rs *runState) {
	for _, ed := range e.outs[n.ID] {
		if ed.SourceHandle != handle {
			continue
		}
		if port, ok := auxPort(ed.TargetHandle); ok && port != "data" {
			if aux[ed.Target] == nil {
				aux[ed.Target] = map[string]any{}
			}
			aux[ed.Target][port] = out
			continue
		}
		if q != nil {
			*q = append(*q, qEntry{nodeID: ed.Target, packet: out})
		}
	}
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
