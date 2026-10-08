// Node-engine wiring: bridges the canvas (topologystore) to the canvas
// execution engine (nodelogic/base). All entry business (entry-1 EYE
// activity, entry-2 poll results, entry-3 sweep) runs through the canvas;
// there is no hardcoded business fallback anymore. Inbound activity logging
// and reminder evaluation stay on their existing paths (logs are observers,
// never node-gated).
package app

import (
	"errors"
	"fmt"
	"sync"
	"sync/atomic"

	"github.com/woohahahaaa/wogo/center/internal/config"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/overrides"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
	"github.com/woohahahaaa/wogo/center/internal/topologystore"
)

type nodeEngineGateway struct {
	mu    sync.Mutex
	store *topologystore.Store
	gen   uint64
	eng   *base.Engine
	// onError 上报画布/引擎侧错误（解析失败、链执行失败）。app 注入的实现
	// 负责限频并推系统通知；nil = 只静默（测试）。
	onError func(string)
	// Timer 自计时记账：lastSweep 记每个 Timer 节点上次触发时刻（unix 秒）；
	// sweeping 防重入——上一轮扫表未结束时跳过本轮 tick。
	lastSweep map[string]int64
	sweeping  atomic.Bool
	// enabled 是全局监控闸门：报告 false 时整个节点系统停机——入口1 事件链、
	// 入口2/3 的定时链与轮询链一律不执行。nil = 永远执行。
	enabled func() bool
}

func newNodeEngineGateway(store *topologystore.Store, onError func(string)) *nodeEngineGateway {
	return &nodeEngineGateway{store: store, onError: onError}
}

// SetEnabled installs the global monitoring gate. While it reports false the
// gateway skips every chain execution (entry-1 events, entry-2 poll result,
// entry-3 sweep, timer chains). Pass nil to disable the gate.
func (g *nodeEngineGateway) SetEnabled(fn func() bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.enabled = fn
}

func (g *nodeEngineGateway) reportError(format string, args ...any) {
	if g.onError == nil {
		return
	}
	g.onError(fmt.Sprintf(format, args...))
}

// run executes one EYE activity event through the canvas. Returns
// (handled, nil) when the canvas processed it; (false, nil) means there is
// no canvas yet (no flow saved) — the caller logs the gap, it is not
// patched with hardcoded business. 链上执行失败经 onError 上报（系统通知），
// 调用方原有的日志照旧。
func (g *nodeEngineGateway) run(event map[string]any) (bool, error) {
	handled, err := g.exec(func(eng *base.Engine) error { return eng.Run(event) })
	if err != nil {
		g.reportError("事件链执行失败：%v", err)
	}
	return handled, err
}

// runPoll executes one entry-3 sweep for a single session (the poller calls
// this per node in its tree walk).
func (g *nodeEngineGateway) runPoll(sessionID string) error {
	err := g.execErr(func(eng *base.Engine) error {
		return eng.RunPoll(map[string]any{"sessionID": sessionID})
	})
	if err != nil {
		g.reportError("扫表链执行失败：%v", err)
	}
	return err
}

// runPollResult executes the entry-2 chain once per poll cycle. The chain
// queries every session itself (查询 EYE node), so no session is handed in.
func (g *nodeEngineGateway) runPollResult() error {
	err := g.execErr(func(eng *base.Engine) error {
		return eng.RunPollResult(map[string]any{})
	})
	if err != nil {
		g.reportError("轮询链执行失败：%v", err)
	}
	return err
}

// SweepTimers 是 Timer 自计时的执行面：宿主 ticker 每秒调用一次，网关对
// 画布上每个 Timer 节点检查「距上次触发是否已满周期」，到期即从该 Timer
// 起跑整链。上一轮扫表还在跑（链上有网络/延迟节点）时本轮直接跳过，绝不
// 重入——宁可晚一拍，不可并发写活动表。lastSweep 按 Timer 节点 ID 记账，
// 画布重建（同 ID）后周期衔接不重置；节点被删则连同记录一起失效。
func (g *nodeEngineGateway) SweepTimers(nowSec int64) {
	if !g.sweeping.CompareAndSwap(false, true) {
		return
	}
	defer g.sweeping.Store(false)
	g.mu.Lock()
	last := g.lastSweep
	g.mu.Unlock()
	var attempted []string
	if _, err := g.exec(func(eng *base.Engine) error {
		for _, t := range eng.Timers() {
			if nowSec-last[t.ID] < int64(t.PeriodSec) {
				continue
			}
			attempted = append(attempted, t.ID)
			if err := eng.RunTimer(t.ID, nil); err != nil {
				return fmt.Errorf("Timer 节点 %s 执行失败：%w", t.ID, err)
			}
		}
		return nil
	}); err != nil {
		// 上报一次错误。失败节点照常记入 lastSweep（attempted）：下轮重试
		// 排在完整周期之后，不会每秒热重试。
		g.reportError("%v", err)
	}
	g.mu.Lock()
	if g.lastSweep == nil {
		g.lastSweep = map[string]int64{}
	}
	for _, id := range attempted {
		g.lastSweep[id] = nowSec
	}
	g.mu.Unlock()
}

// hasTimer 报告当前画布是否携带指定周期（秒）的 Timer 节点。app 启动装配
// 用它决定 poller 的画布接管方式：Timer 自计时的链不再由 poller 驱动。
func (g *nodeEngineGateway) hasTimer(periodSec string) bool {
	eng, err := g.engine()
	if err != nil || eng == nil {
		return false
	}
	return eng.HasTimerPeriod(periodSec)
}

// entry3Active reports whether the drawn topology owns entry-3 (carries a
// 定时器(周期秒=1) sweep trigger). Used to stand down the hardcoded
// progress-reminder scan so prompts are never sent twice.
func (g *nodeEngineGateway) entry3Active() bool {
	eng, err := g.engine()
	if err != nil || eng == nil {
		return false
	}
	if !eng.HasTimerPeriod("1") {
		return false
	}
	// A stored legacy canvas still references the retired progress fields and
	// can no longer send progress reminders; let the hardcoded scan own them
	// until the canvas is rebuilt from the new default.
	return !eng.LegacyProgressCanvas()
}

// exec runs fn against the (lazily rebuilt, generation-checked) engine with the
// global monitoring gate honored.
func (g *nodeEngineGateway) exec(fn func(*base.Engine) error) (bool, error) {
	return g.execGate(fn, true)
}

// runUser executes a chain a human explicitly asked for (UI buttons such as
// Boss Stop): same as run, but the global monitoring gate is bypassed — 手动
// 操作在监控关闭时也要生效。
func (g *nodeEngineGateway) runUser(event map[string]any) (bool, error) {
	handled, err := g.execGate(func(eng *base.Engine) error { return eng.Run(event) }, false)
	if err != nil {
		g.reportError("手动操作链执行失败：%v", err)
	}
	return handled, err
}

// execGate is the shared body: honorGate=false skips the monitoring gate.
func (g *nodeEngineGateway) execGate(fn func(*base.Engine) error, honorGate bool) (bool, error) {
	g.mu.Lock()
	enabled := g.enabled
	g.mu.Unlock()
	if honorGate && enabled != nil && !enabled() {
		// 全局监控关闭：整个节点系统停机。handled=true 表示「由系统策略
		// 处理」，调用方不会误报「画布未保存 flow」。
		return true, nil
	}
	eng, err := g.engine()
	if err != nil || eng == nil {
		return false, err
	}
	if err := fn(eng); err != nil {
		return false, err
	}
	return true, nil
}

// execErr is exec with the handled-flag collapsed to "err == nil".
func (g *nodeEngineGateway) execErr(fn func(*base.Engine) error) error {
	_, err := g.exec(fn)
	return err
}

// engine returns the cached engine, rebuilt when the canvas generation
// changed. nil (no error) means: no canvas yet — caller falls back.
// 解析失败（画布 JSON 损坏）经 onError 上报，不再静默吞掉——「画布坏了」
// 与「还没画布」必须能区分开。
func (g *nodeEngineGateway) engine() (*base.Engine, error) {
	if g == nil || g.store == nil {
		return nil, nil
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if gen := g.store.Generation(); gen != g.gen || g.eng == nil {
		g.eng = nil
		// EffectiveFlow: live canvas →「设为默认拓扑」→ 出厂内嵌画布。全新安装
		// （store 为空、用户还没打开过拓扑页）也必须从第一笔活动起就跑画布——
		// Session Sheet 的行由画布节点创建，没有 flow 就没有活动表。
		flow := g.store.EffectiveFlow()
		if len(flow) > 0 {
			eng, err := base.NewEngine(flow, nodelogic.NodeRunner)
			if err != nil {
				if errors.Is(err, base.ErrCycle) {
					g.reportError("已拒绝执行：%v", err)
				} else {
					g.reportError("画布解析失败，全部事件暂不处理：%v", err)
				}
			} else {
				g.eng = eng
				for _, label := range eng.Deprecated() {
					g.reportError("节点 %s 已废弃（对应函数已删除），执行时跳过", label)
				}
			}
		}
		g.gen = gen
	}
	return g.eng, nil
}

// bossDispatch executes one boss tool call for the canvas's 调用boss工具
// node. Semantics mirror the wsserver OnBoss/OnBossStop/OnBossProgress
// callbacks exactly (same sheet writes and evaluate hooks); no abort frame
// is ever sent to the paired eye.
func bossDispatch(eventType, sessionID string, detail map[string]any, sh *sheet.Sheet, ov *overrides.Store, cfg config.Config, errCh chan<- string, logf func(string, ...interface{})) (bool, string) {
	switch eventType {
	case "boss_quiet":
		if sessionID == "" {
			return false, "调用 boss 工具：boss_quiet（无 sessionID）"
		}
		seconds := 0
		if m, ok := detail["minutes"].(float64); ok {
			seconds = int(m) * 60
		}
		if seconds == 0 {
			seconds = cfg.QuietDefaultMin * 60
		}
		if seconds == cfg.QuietDefaultMin*60 {
			if err := ov.Delete(sessionID); err != nil {
				pushErr(errCh, fmt.Sprintf("override delete: %v", err))
				return false, fmt.Sprintf("调用 boss 工具：boss_quiet 覆盖删除失败：%v", err)
			}
		} else if err := ov.Set(sessionID, seconds, protocol.Now()); err != nil {
			pushErr(errCh, fmt.Sprintf("override write: %v", err))
			return false, fmt.Sprintf("调用 boss 工具：boss_quiet 覆盖写入失败：%v", err)
		}
		if node, ok := sh.Find(sessionID); ok {
			node.QuietSeconds = seconds
		}
		return true, fmt.Sprintf("调用 boss 工具：boss_quiet（session=%s，静默阈值 %ds）", sessionID, seconds)
	case "boss_stop":
		// 只在本侧落状态：绝不向对端 eye 发 send.abort，远端 agent 的
		// session 由它自己继续/结束，Center 不主动终止。有活跃子会话时置
		// subsession_working（等子会话跑完），否则 stopped；进度字段清零。
		sh.StopOrSubsession(sessionID, protocol.Now())
		sh.ClearProgress(sessionID)
		return true, fmt.Sprintf("调用 boss 工具：boss_stop（session=%s，已按子会话判断落状态）", sessionID)
	case "boss_progress":
		if sessionID == "" || !sh.IsRoot(sessionID) {
			return true, fmt.Sprintf("调用 boss 工具：boss_progress（session=%s，非 root，忽略）", sessionID)
		}
		var percent *int
		var remaining *int64
		if p, ok := detail["progressPercent"].(float64); ok {
			v := int(p)
			percent = &v
		}
		if s, ok := detail["remainingSeconds"].(float64); ok {
			v := int64(s)
			remaining = &v
		}
		// 预处理兜底：100% 或剩余 0 秒等同 boss stop（正常路径由入口1 的
		// 条件节点分流，这里是旧画布/未分流时的兜底）。
		if (percent != nil && *percent >= 100) || (remaining != nil && *remaining <= 0) {
			sh.StopOrSubsession(sessionID, protocol.Now())
			sh.ClearProgress(sessionID)
			return true, fmt.Sprintf("调用 boss 工具：boss_progress（session=%s，按 stop 处理）", sessionID)
		}
		sh.UpdateProgress(sessionID, percent, remaining)
		return true, fmt.Sprintf("调用 boss 工具：boss_progress（session=%s）", sessionID)
	default:
		return false, fmt.Sprintf("调用 boss 工具：未知命令 %s（session=%s）", eventType, sessionID)
	}
}

// activeEventType maps an ActivePayload onto the canvas event types the
// entry-1 条件分流 routes on. Empty means "not an entry-1 event".
func activeEventType(p protocol.ActivePayload) string {
	switch {
	case p.User:
		return "user_text_input"
	case p.Tool:
		return "agent_tool_call"
	default:
		return "agent_text_output"
	}
}

// activeEventSuppressed 是「反复活」闸门：当 inbound 事件是 agent_tool_call 且
// 该会话当前处于 stopped / sick / remind_failed 时返回 true，调用方跳过本次画布
// 执行。背景：boss stop 与同一秒到达的工具调用事件竞争，入口1 的复活链
// （Condition activeEvent → Session Sheet 写 State=working）会无条件把刚停的
// 会话复活成 working，最终状态错成 working。user_text_input 是真实用户消息，
// 永不被拦——它必须仍能复活。
func activeEventSuppressed(sh *sheet.Sheet, eventType, sessionID string) bool {
	if eventType != "agent_tool_call" || sessionID == "" || sh == nil {
		return false
	}
	n, ok := sh.Find(sessionID)
	if !ok {
		return false
	}
	switch n.State {
	case sheet.StateStopped, sheet.StateSick, sheet.StateRemindFailed:
		return true
	}
	return false
}

// dispatchActiveEvent 是 WS OnActive 与 hook 活动路径共用的画布派发口：先过
// 反复活闸门，再交给 nodeGW.run。被闸门拦下时返回 (true, nil)——表示「已按
// 策略处理」，调用方不再按「画布未保存 flow」告警。
func dispatchActiveEvent(g *nodeEngineGateway, sh *sheet.Sheet, event map[string]any) (bool, error) {
	eventType, _ := event["eventType"].(string)
	sessionID, _ := event["sessionID"].(string)
	if activeEventSuppressed(sh, eventType, sessionID) {
		return true, nil
	}
	return g.run(event)
}
