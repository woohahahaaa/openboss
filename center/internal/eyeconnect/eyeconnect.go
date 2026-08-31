// Package eyeconnect classifies how Center connects to each agent's eyes and
// picks a delivery target for a session. Different host software report and
// receive differently, so the connection method is per agent type instead of
// one hard-coded path:
//
//   - paired            — the eye observes the session over a live WebSocket,
//                         so Center can pair the session to one eye and route
//                         through that record (opencode, openclaw, workbuddy).
//   - hook_attributed   — the session is only ever reported over HTTP hooks;
//                         no WebSocket observation exists and no pairing can
//                         form, so delivery routes by the hook-attributed
//                         agent to any live eye of that agent (chatgpt).
//
// Center (center/internal/wsserver) imports this package and dispatches the
// per-session delivery decision on TypeForAgent.
package eyeconnect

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

// TypeForAgent returns the connection type for an agent. Unknown/new agents
// default to the historical paired route. chatgpt (an HTTP-hook-only host)
// gets the hook-attributed route because its eyes never observe sessions over
// WebSocket, so a pairing can never form to route through.
func TypeForAgent(agent string) Type {
	switch agent {
	case "chatgpt":
		return TypeHookAttributed
	default:
		return TypePaired
	}
}