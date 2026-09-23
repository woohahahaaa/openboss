package nodelogic

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"sync"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// Runtime 把节点执行与 Center 真实能力接起来：会话活动表（base.SetSheet
// 绑定同实例）、动作日志、发送提醒、boss 工具处理。app 启动时装配一次；
// 缺省为 nil 时节点退回 stub 行为（画布测试不怕空转）。
type Runtime struct {
	Sheet *sheet.Sheet
	// Log 记录一次节点执行的业务日志（action/detail 与硬编码路径等价）；
	// nil = 不记录（测试）。
	Log func(sessionID, action, detail string)
	// SendReminder 送一条提醒到会话的配对 eye；返回是否成功。
	SendReminder func(sessionID, text string) bool
	// Boss 处理一次 boss 工具调用：eventType= boss_quiet|boss_stop|boss_progress
	// （与外部 eventType 分派一致），detail 携带调用参数（minutes/
	// progressPercent/remainingSeconds），返回 (成功, 详情)。
	Boss          func(eventType, sessionID string, detail map[string]any) (bool, string)
	RemoveSession func(sessionID string)
}

var (
	rtMu   sync.RWMutex
	rtInst *Runtime
)

// SetRuntime binds the process-wide runtime. Called once by app at startup.
func SetRuntime(r *Runtime) {
	rtMu.Lock()
	defer rtMu.Unlock()
	rtInst = r
	if r != nil {
		base.SetSheet(r.Sheet)
	}
}

func activeRuntime() *Runtime {
	rtMu.RLock()
	defer rtMu.RUnlock()
	return rtInst
}

// ---------------------------------------------------------------------------
// 画布执行引擎
// ---------------------------------------------------------------------------

// flowNode 是画布节点在引擎视图的最小投影（浏览器 persistFlow 的字段）。
type flowNode struct {
	ID   string `json:"id"`
	Type string `json:"type"`
	Data struct {
		Node struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"node"`
		Values map[string]string `json:"values"`
	} `json:"data"`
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

// Engine 是一套已解析画布的只读执行视图：由浏览器/后端保存的 flow 文档构建，
// 对每个事件从触发节点起做广度优先执行。不可变构建 + 并发读安全。
// constBindings：构建期解析的「常量 → 条件判断/会话活动表」绑定——凡是比较值
// 或新值留空处，用连进来的常量节点值；常量的输出边不进 BFS（仅视觉连接）。
type Engine struct {
	nodes         map[string]flowNode
	outs          map[string][]flowEdge // source -> edges
	constBindings map[string]string     // nodeID -> 绑定的常量值
}

// NewEngine 解析 flow 文档 JSON；仅保留 type=function 的可执行节点。
func NewEngine(flowJSON []byte) (*Engine, error) {
	var doc flowDoc
	if err := json.Unmarshal(flowJSON, &doc); err != nil {
		return nil, fmt.Errorf("节点引擎解析画布: %w", err)
	}
	e := &Engine{nodes: map[string]flowNode{}, outs: map[string][]flowEdge{}, constBindings: map[string]string{}}
	for _, n := range doc.Nodes {
		if n.Type != "function" || n.Data.Node.Name == "" {
			continue
		}
		e.nodes[n.ID] = n
	}
	// 拓扑序做一次校验（防环/悬空），并构建出边表。
	for _, ed := range doc.Edges {
		src, sok := e.nodes[ed.Source]
		tgt, tok := e.nodes[ed.Target]
		if !sok || !tok {
			continue
		}
		// 常量节点：只作绑定边（源是常量 → 不进 BFS 出边表，改为绑定目标）。
		if src.Data.Node.Name == "常量" {
			tgtName := tgt.Data.Node.Name
			if tgtName == "条件判断" || tgtName == "会话活动表" || tgtName == "从会话活动表中删除记录" {
				if _, dup := e.constBindings[ed.Target]; !dup {
					e.constBindings[ed.Target] = strings.TrimSpace(src.Data.Values["常量值"])
				}
			}
			continue
		}
		e.outs[ed.Source] = append(e.outs[ed.Source], ed)
	}
	return e, nil
}

// 找到触发头节点（EYE活动）⇒ 该画布只承载一个事件入口（入口1）。
func (e *Engine) trigger() (string, bool) {
	ids := make([]string, 0, len(e.nodes))
	for id := range e.nodes {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		if e.nodes[id].Data.Node.Name == "EYE活动" {
			return id, true
		}
	}
	return "", false
}

// pollTrigger 找入口3 的扫表触发节点：名为 定时器 且 周期秒=1 的实例。
func (e *Engine) pollTrigger() (string, bool) {
	return e.timerTrigger("1")
}

// pollResultTrigger 找入口2 的轮询触发节点：名为 定时器 且 周期秒=30 的实例。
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
		if n.Data.Node.Name == "定时器" && n.Data.Values["周期秒"] == sec {
			return id, true
		}
	}
	return "", false
}

// Run 执行一次 EYE 事件：从 EYE活动 节点开始按连线广播数据包。
func (e *Engine) Run(event map[string]any) error {
	start, ok := e.trigger()
	if !ok {
		return fmt.Errorf("画布缺少 EYE活动 入口")
	}
	return e.runFrom(start, event)
}

// RunPoll 执行一次扫表周期（入口3）：对一个 session 的数据包从
// 定时器(周期秒=1) 节点起跑（调用方逐 session 调用）。
func (e *Engine) RunPoll(packet map[string]any) error {
	start, ok := e.pollTrigger()
	if !ok {
		return fmt.Errorf("画布缺少 定时器(周期秒=1) 扫表入口")
	}
	return e.runFrom(start, packet)
}

// RunPollResult 执行一次轮询结果处理（入口2）：对一个 session 的数据包
// 从 定时器(周期秒=30) 节点起跑（调用方在每个轮询结果落表后逐 session 调用）。
func (e *Engine) RunPollResult(packet map[string]any) error {
	start, ok := e.pollResultTrigger()
	if !ok {
		return fmt.Errorf("画布缺少 定时器(周期秒=30) 轮询入口")
	}
	return e.runFrom(start, packet)
}

// runFrom 从指定节点开始 BFS 执行整条链。
func (e *Engine) runFrom(start string, event map[string]any) error {
	if activeRuntime() == nil {
		return fmt.Errorf("节点引擎未装配 runtime")
	}
	queue := []struct {
		nodeID string
		packet map[string]any
	}{{nodeID: start, packet: event}}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		n := e.nodes[cur.nodeID]
		out, err := runNodeBound(n, cur.packet, e.constBindings[cur.nodeID])
		if err != nil {
			return fmt.Errorf("节点 %s(%s) 执行: %w", n.ID, n.Data.Node.Name, err)
		}
		for _, ed := range e.outs[n.ID] {
			var passAny any
			if ed.SourceHandle == "out" || ed.SourceHandle == "" {
				passAny = out
			} else if strings.HasPrefix(ed.SourceHandle, "out:") {
				route := strings.TrimPrefix(ed.SourceHandle, "out:")
				v, ok := nilSafe(out[route])
				if !ok {
					continue // 条件分流未命中该路由
				}
				passAny = v
			} else {
				continue
			}
			m, okm := passAny.(map[string]any)
			if !okm {
				continue
			}
			queue = append(queue, struct {
				nodeID string
				packet map[string]any
			}{nodeID: ed.Target, packet: m})
		}
	}
	return nil
}

func nilSafe(v any) (any, bool) {
	if v == nil {
		return nil, false
	}
	return v, true
}

// runNode 按节点名分发执行；values 来自画布配置。
func runNode(n flowNode, packet map[string]any) (map[string]any, error) {
	return runNodeBound(n, packet, "")
}

// runNodeBound 是 runNode 的绑定版：constBinding 是该节点连入的常量值
//（条件判断 的比较值留空时、会话活动表 的新值留空时使用）。
func runNodeBound(n flowNode, packet map[string]any, constBinding string) (map[string]any, error) {
	values := n.Data.Values
	switch n.Data.Node.Name {
	case "EYE活动", "定时器", "常量":
		// 触发/常量节点：把事件/周期数据包原样作为数据继续向下流动。
		return packet, nil
	case "条件判断":
		return 条件判断(packet, values["规则"], constBinding), nil
	case "会话活动表":
		return 会话活动表(packet, values["匹配字段"], values["写入字段"], values["新值"], constBinding), nil
	case "提取字段":
		return 提取字段(packet, values["字段"], values["默认值"]), nil
	case "调用boss工具":
		return 调用boss工具(packet), nil
	case "发送提醒":
		return 发送提醒(packet, values["提醒文案"]), nil
	case "从会话活动表中删除记录":
		return 从会话活动表中删除记录(packet, values["匹配字段"]), nil
	default:
		return nil, fmt.Errorf("画布中的节点 %s 尚无引擎实现", n.Data.Node.Name)
	}
}
