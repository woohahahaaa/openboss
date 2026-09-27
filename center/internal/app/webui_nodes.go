// Node-engine wiring: bridges the canvas (topologystore) to the canvas
// execution engine (nodelogic/base). All entry business (entry-1 EYE
// activity, entry-2 poll results, entry-3 sweep) runs through the canvas;
// there is no hardcoded business fallback anymore. Inbound activity logging
// and reminder evaluation stay on their existing paths (logs are observers,
// never node-gated).
package app

import (
	"fmt"
	"sync"

	"github.com/woohahahaaa/wogo/center/internal/activitylog"
	"github.com/woohahahaaa/wogo/center/internal/config"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/overrides"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
	"github.com/woohahahaaa/wogo/center/internal/topologystore"
	"github.com/woohahahaaa/wogo/center/internal/wsserver"
)

type nodeEngineGateway struct {
	mu    sync.Mutex
	store *topologystore.Store
	gen   uint64
	eng   *base.Engine
}

func newNodeEngineGateway(store *topologystore.Store) *nodeEngineGateway {
	return &nodeEngineGateway{store: store}
}

// run executes one EYE activity event through the canvas. Returns
// (handled, nil) when the canvas processed it; (false, nil) means there is
// no canvas yet (no flow saved) — the caller logs the gap, it is not
// patched with hardcoded business.
func (g *nodeEngineGateway) run(event map[string]any) (bool, error) {
	return g.exec(func(eng *base.Engine) error { return eng.Run(event) })
}

// runPoll executes one entry-3 sweep for a single session (the poller calls
// this per node in its tree walk).
func (g *nodeEngineGateway) runPoll(sessionID string) error {
	return g.execErr(func(eng *base.Engine) error {
		return eng.RunPoll(map[string]any{"sessionID": sessionID})
	})
}

// runPollResult executes the entry-2 chain once per poll cycle. The chain
// queries every session itself (查询 EYE node), so no session is handed in.
func (g *nodeEngineGateway) runPollResult() error {
	return g.execErr(func(eng *base.Engine) error {
		return eng.RunPollResult(map[string]any{})
	})
}

// entry3Active reports whether the drawn topology owns entry-3 (carries a
// 定时器(周期秒=1) sweep trigger). Used to stand down the hardcoded
// progress-reminder scan so prompts are never sent twice.
func (g *nodeEngineGateway) entry3Active() bool {
	eng, err := g.engine()
	if err != nil || eng == nil {
		return false
	}
	return eng.HasPollTrigger()
}

// exec runs fn against the (lazily rebuilt, generation-checked) engine.
func (g *nodeEngineGateway) exec(fn func(*base.Engine) error) (bool, error) {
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
func (g *nodeEngineGateway) engine() (*base.Engine, error) {
	if g == nil || g.store == nil {
		return nil, nil
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if gen := g.store.Generation(); gen != g.gen || g.eng == nil {
		g.eng = nil
		flow := g.store.Flow()
		if len(flow) > 0 {
			if eng, err := base.NewEngine(flow, nodelogic.NodeRunner); err == nil {
				g.eng = eng
			}
		}
		g.gen = gen
	}
	return g.eng, nil
}

// bossDispatch executes one boss tool call for the canvas's 调用boss工具
// node. Semantics mirror the wsserver OnBoss/OnBossStop/OnBossProgress
// callbacks exactly (same sheet writes, abort frames, evaluate hooks).
func bossDispatch(eventType, sessionID string, detail map[string]any, sh *sheet.Sheet, ov *overrides.Store, ws *wsserver.Server, cfg config.Config, errCh chan<- string, logf func(string, ...interface{})) (bool, string) {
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
		sh.Stop(sessionID, protocol.Now())
		if err := abortWithCorrelation(ws, sessionID); err != nil && !isHostCapabilityReply(err) {
			pushErr(errCh, fmt.Sprintf("send abort after boss_stop: %v", err))
		}
		return true, fmt.Sprintf("调用 boss 工具：boss_stop（session=%s，已置 stopped 并发送中止）", sessionID)
	case "session_stop", "session_abort":
		// Stop/abort lifecycle events are boss-stop semantics: an explicit
		// stop suspends the session until new activity revives it.
		sh.Stop(sessionID, protocol.Now())
		if eventType == "session_stop" {
			if err := abortWithCorrelation(ws, sessionID); err != nil && !isHostCapabilityReply(err) {
				pushErr(errCh, fmt.Sprintf("send abort after stop: %v", err))
			}
		}
		return true, fmt.Sprintf("停止生命周期：%s（session=%s，已置 stopped）", eventType, sessionID)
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
		sh.UpdateProgress(sessionID, percent, remaining)
		if percent != nil && *percent >= 100 {
			sh.Stop(sessionID, protocol.Now())
			if err := abortWithCorrelation(ws, sessionID); err != nil && !isHostCapabilityReply(err) {
				pushErr(errCh, fmt.Sprintf("send abort after 100%% progress: %v", err))
			}
		}
		return true, fmt.Sprintf("调用 boss 工具：boss_progress（session=%s）", sessionID)
	default:
		return false, fmt.Sprintf("调用 boss 工具：未知命令 %s（session=%s）", eventType, sessionID)
	}
}

var _ = activitylog.ActionSessionStopped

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
