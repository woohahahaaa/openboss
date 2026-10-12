// Package eyeconnect classifies how Center connects to each agent's eyes and
// picks a delivery target for a session. Different host software report and
// receive differently, so the connection method is per agent type instead of
// one hard-coded path:
//
//   - paired            — the eye observes the session over a live WebSocket,
//     so Center can pair the session to one eye and route
//     through that record (opencode, openclaw, workbuddy).
//   - hook_attributed   — the session is only ever reported over HTTP hooks;
//     no WebSocket observation exists and no pairing can
//     form, so delivery routes by the hook-attributed
//     agent to any live eye of that agent (chatgpt).
//
// Which agents SUPPORT pairing is a product decision, declared in
// pairing-supported.json (the JSON is the single source of truth; EYE/<agent>/
// manifests also carry install payloads but the pairing whitelist lives here).
// Center (center/internal/wsserver) imports this package and dispatches the
// per-session delivery decision on TypeForAgent.
package eyeconnect

import (
	_ "embed"
	"encoding/json"
	"sync"
)

//go:embed pairing-supported.json
var pairingSupportedJSON []byte

// Type is the connection method Center uses to deliver commands to an agent's
// sessions.
type Type string

const (
	// TypePaired routes through the recorded session↔eye pairing, established
	// and refreshed by WebSocket observations. Multi-workspace safe: one eye
	// per session, no duplicate injection.
	TypePaired Type = "paired"
	// TypeHookAttributed routes sessions by their hook-recorded agent to any
	// live eye of that agent — the sessionID rides in the frame payload, so
	// the exact eye does not matter as long as it serves the agent.
	TypeHookAttributed Type = "hook_attributed"
)

// PairingSupportedAgents is the product-level whitelist of hosts that support
// session↔EYE pairing, read once from pairing-supported.json. Pairing is not
// configurable: every agent listed here always runs in pairing mode, and
// everything else shows "不支持" in the UI and routes by agent attribution.
var PairingSupportedAgents = loadPairingSupported()

func loadPairingSupported() map[string]bool {
	var doc struct {
		PairingSupportedAgents []string `json:"pairingSupportedAgents"`
	}
	if err := json.Unmarshal(pairingSupportedJSON, &doc); err != nil {
		return map[string]bool{}
	}
	out := make(map[string]bool, len(doc.PairingSupportedAgents))
	for _, agent := range doc.PairingSupportedAgents {
		out[agent] = true
	}
	return out
}

// SupportsPairing reports whether an agent's connection method supports
// pairing (product whitelist, see pairing-supported.json): its eye observes
// sessions over a live WebSocket, so session↔eye pairings can form. Everything
// else (hook-attributed hosts and hosts without a product decision) shows
// "不支持" in the UI and routes by agent attribution.
func SupportsPairing(agent string) bool {
	return PairingSupportedAgents[agent]
}

// TypeForAgent returns the connection type for an agent. Unknown/new agents
// default to the historical paired route. chatgpt and claude (HTTP-hook-only
// hosts) get the hook-attributed route because their eyes never observe
// sessions over WebSocket, so a pairing can never form to route through.
func TypeForAgent(agent string) Type {
	switch agent {
	case "chatgpt", "claude":
		return TypeHookAttributed
	default:
		return TypePaired
	}
}

var _ = sync.Once{}
