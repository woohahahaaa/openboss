package eyeconnect

// TypeHookAttributed method — used by host software that reports sessions only
// over HTTP lifecycle hooks and exposes no observable stream on the eye's
// WebSocket (chatgpt). Its eye/MCP child is short-lived and pinned to the
// NOT_PAIRABLE sentinel (-1 on agentPID/eyeStartedAtMs), so Center can neither
// pair by process identity nor by observation: the session leaves no pairing
// record at all.
//
// How it connects and routes:
//   - the eye registers over WS whenever the host spawns its MCP child (one per
//     active session), carrying the full per-agent session store;
//   - the session's existence/agent only ever arrive via HTTP hooks, which
//     record the attribution (agent) but cannot claim a pairing;
//   - delivery therefore routes the sessionID to ANY live eye of the attributed
//     agent — the frame already names the exact session, and every eye of the
//     agent can reach it, so pairing buys nothing here and is skipped.
//
// PickHookAttributedTarget is the pure decision this method makes; it is owned
// by this file so the "how to deliver to a hook-attributed session" rule lives
// with the method instead of buried in the server.

// EyeCandidate is the minimal view of one connected eye that the
// hook-attributed method needs to pick a delivery target.
type EyeCandidate struct {
	// Agent the eye belongs to.
	Agent string
	// EyeID stable identity (for NOT_PAIRABLE hosts: hostID_-1_-1).
	EyeID string
	// Selected reports whether the eye sits in the currently selected set.
	Selected bool
	// Online reports whether the connection is currently usable for delivery.
	Online bool
}

// PickHookAttributedTarget selects the delivery eye for a session attributed
// to agent by HTTP hooks. Prefers a selected live eye for determinism, then
// any live eye of the agent, then nil. The order of candidates is the caller's
// choice; selection is the tie-breaker, not the arbiter.
func PickHookAttributedTarget(agent string, candidates []EyeCandidate) *EyeCandidate {
	var fallback *EyeCandidate
	for i := range candidates {
		c := &candidates[i]
		if c.Agent != agent || !c.Online {
			continue
		}
		if c.Selected {
			return c
		}
		if fallback == nil {
			fallback = c
		}
	}
	return fallback
}