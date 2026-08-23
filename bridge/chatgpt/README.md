# WOGO Bridge for ChatGPT (macOS desktop)

Connects a running **ChatGPT** desktop session (Codex host) to the **WOGO
Central** watchdog over the same WebSocket protocol the OpenCode, OpenClaw,
and WorkBuddy bridges use. Exposes the `wogo` / `wogo_pause` MCP tools to
ChatGPT so the user can set quiet-threshold overrides for the current session.

The plugin is a pure-file install — no CLI, no network fetch, no marketplace
sign-in. Drop the folder, append one TOML block, restart ChatGPT.

## Architecture (one screen)

```
┌─────────────────┐   ┌─────────────────┐   ┌─────────────────┐
│  ChatGPT        │   │  wogo-bridge    │   │  WOGO Central   │
│  (Codex host)   │   │  (MCP stdio)    │   │  (watchdog)     │
│                 │   │                 │   │                 │
│  MCP stdio ◀────┼───┼─ tools:         │   │                 │
│   wogo          │   │   wogo          │   │                 │
│   wogo_pause    │   │   wogo_pause    │   │                 │
│                 │   │                 │   │                 │
│                 │   │   WebSocket ────┼───┼─ tool.wogo      │
│                 │   │                 │   │   tool.wogo_paus│
└─────────────────┘   └─────────────────┘   └─────────────────┘
```

The bridge is an **external Node process** spawned by ChatGPT's Codex host
from `~/.codex/config.toml` (`[mcp_servers.wogo]`, STDIO transport). It owns
the WebSocket to Central. Sessions use one stable placeholder ID
(`chatgpt-session`) unless `WOGO_BRIDGE_SESSION_ID` is set per session.

## Prerequisites

1. **WOGO Central is running** (`~/.wogo/port` exists or `WOGO_PORT` is set).
2. **ChatGPT desktop (macOS)** with a Codex-enabled session (the app creates
   `~/.codex/config.toml` on first use).
3. **Node ≥ 20** — the bridge targets ES2022.

## Install

```bash
# 1. Build the bundled daemon (one-time).
cd bridge/chatgpt
bun install
bun run build

# 2. Install via the manifest (copies the bridge, appends the MCP server
#    block to ~/.codex/config.toml, copies the wogo skill).
cd ../../central && WOGO_BRIDGE_DIR=../bridge go run ./cmd/install-bridge --agent chatgpt
```

Or do it by hand: copy `bin/wogo-bridge.js` to `~/.codex/wogo-bridge/bin/`,
append the `[mcp_servers.wogo]` block from `manifest.json` to
`~/.codex/config.toml`, and copy `skills/wogo/SKILL.md` to
`~/.codex/skills/wogo/`.

Restart ChatGPT (or type `/mcp` in the Codex composer to view connected
servers). You should see two new MCP tools available to the agent: **`wogo`**
and **`wogo_pause`**.

## What the bridge does at runtime

### Tools exposed to ChatGPT (via MCP)

| Tool          | Args                  | Behavior                                                                                  |
|---------------|-----------------------|-------------------------------------------------------------------------------------------|
| `wogo`        | `{ minutes: 1..1440 }`| Set the WOGO quiet threshold override for the current session. Forwarded to Central.      |
| `wogo_pause`  | none                  | Tell Central the session is done / blocked on user input. Central acks and prunes sheet.  |

Both tool descriptions teach the model to treat `/wogo <N>`, `wogo <N>`, and
a standalone `wogo_pause` line as requests to call the tool.

### What is NOT supported (ChatGPT bridges only)

ChatGPT exposes no external control-plane API (unlike WorkBuddy's `cbc
--serve`), so Central→bridge frames that need one are answered with
`Error` frames:

| Central frame      | Bridge reply                                          |
|--------------------|-------------------------------------------------------|
| `remind`           | Error "chatgpt bridge does not support remind"        |
| `abort` / `oc.abort` | Error "chatgpt bridge does not support abort"       |
| `oc.session.get/list/status` | Error (no ChatGPT session API)              |
| `oc.prompt_async`  | Error "chatgpt bridge does not support prompt"        |

There is no auto-activity reporting either (no SSE stream to observe), so
session activity appears when tools are called.

## Uninstall

```bash
rm -rf ~/.codex/wogo-bridge
rm -rf ~/.codex/skills/wogo
# Remove the [mcp_servers.wogo] block from ~/.codex/config.toml
```

## Layout

```
bridge/chatgpt/
├── manifest.json            # install ops for the existing WOGO installer
├── package.json             # npm metadata (build = bun bundle)
├── tsconfig.json            # strict ESM, target ES2022
├── skills/wogo/SKILL.md     # Codex skill teaching /wogo shortcuts
├── src/
│   ├── index.ts             # main entry: --mcp / standalone modes
│   ├── chatgpt-mcp.ts       # stdio JSON-RPC MCP server (wogo, wogo_pause)
│   ├── protocol/protocol.ts # FRAME constants + envelope types
│   ├── wsclient.ts          # WebSocket client to Central
│   ├── state.ts             # BridgeState
│   └── disposable.ts        # cleanup helper
└── bin/
    └── wogo-bridge.js       # bun-bundled output (regenerate)
```

## Versions

- Bridge: `0.1.0` — first MVP. MCP server exposes `wogo`/`wogo_pause`;
  Central-directed remind/abort/oc.* frames answered with Error (no ChatGPT
  control-plane API yet).
- ChatGPT desktop: Codex-hosted MCP via `~/.codex/config.toml`
  (`[mcp_servers.<name>]` tables, STDIO transport).