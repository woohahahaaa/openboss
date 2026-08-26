# OpenBoss Bridge for WorkBuddy

Connects a running **WorkBuddy** session to the **OpenBoss Central** watchdog over
the same WebSocket protocol the OpenCode and OpenClaw bridges use. Forwards
session activity, accepts quiet-session reminders, and aborts stale runs.

The plugin is a pure-file install — no CLI, no network fetch, no marketplace
sign-in. Drop the folder, edit two JSON files, restart WorkBuddy.

## Architecture (one screen)

```
┌─────────────────┐  ┌─────────────────┐  ┌─────────────────┐
│   WorkBuddy     │  │  boss-bridge    │  │ OpenBoss Central│
│   (agent)       │  │  (daemon)       │  │  (watchdog)     │
│                 │  │                 │  │                 │
│  MCP stdio ◀────┼──┼─ tools:         │  │                 │
│   boss          │  │   boss          │  │                 │
│   boss_pause    │  │   boss_pause    │  │                 │
│                 │  │                 │  │                 │
│  HTTP API ──────┼──┼─ HTTP API:      │  │                 │
│   GET/POST/     │  │   listSessions  │  │                 │
│   DELETE /runs  │  │   getSession    │  │                 │
│   SSE /stream   │  │   abortSession  │  │                 │
│                 │  │   promptAsync   │  │                 │
│                 │  │                 │  │                 │
│                 │  │   WebSocket ────┼──┼─ event.active   │
│                 │  │                 │  │   event.pause   │
│                 │  │                 │  │   remind.ack    │
│                 │  │                 │  │   oc.* queries  │
└─────────────────┘  └─────────────────┘  └─────────────────┘
```

The bridge is an **external Node process** started by WorkBuddy's MCP server
config (`bin/boss-bridge.js --mcp`). It owns the WebSocket to Central and
the HTTP client to WorkBuddy. Sessions are addressed by their WorkBuddy
`runId`; Central treats that as an opaque sessionID.

## Prerequisites

1. **OpenBoss Central is running** (`~/.openboss/port` exists or `OPENBOSS_PORT` is set).
2. **WorkBuddy is running with `cbc --serve` reachable** on
   `http://127.0.0.1:8321` (the default). Override with `WOGO_WORKBUDDY_URL`
   if you pinned a different port.
3. **Node ≥ 20** — the bridge targets ES2022.

## Install

```bash
# 1. Build the bundled daemon (one-time).
cd bridge/workbuddy
bun install
bun run build

# 2. Run the install script (copies files + edits two JSON files).
#    The same manifest the openclaw/opencode bridges use applies:
node ../../bin/install.mjs workbuddy   # if you have the installer; otherwise
#    or do it manually:
mkdir -p ~/.workbuddy/plugins/marketplaces/openboss-local/plugins
cp -R . ~/.workbuddy/plugins/marketplaces/openboss-local/plugins/boss-bridge
```

Then edit `~/.workbuddy/plugins/known_marketplaces.json` to register the local
marketplace, and edit `~/.workbuddy/settings.json` to enable the plugin. See
`manifest.json` at this directory root for the exact `jsonSet` operations the
installer performs.

Restart WorkBuddy. The plugin auto-loads via the `openboss-local` marketplace
entry. You should see two new MCP tools available to the agent: **`boss`** and
**`boss_pause`**.

## What the bridge does at runtime

### Tools exposed to the agent (via MCP)

| Tool          | Args                  | Behavior                                                                                     |
|---------------|-----------------------|----------------------------------------------------------------------------------------------|
| `boss`        | `{ minutes: 1..1440 }`| Set the OpenBoss quiet threshold override for the current session. Forwarded to Central.     |
| `boss_pause`  | none                  | Tell Central the session is done / blocked on user input. Central acks and prunes the sheet. |

### Events forwarded to Central

| Trigger on the WorkBuddy SSE stream        | Central frame              |
|--------------------------------------------|----------------------------|
| User message with text `boss_pause`        | `event.pause`              |
| User message starting with `/boss <args>`  | `event.command` (`boss`)   |
| Run completes (`run.completed/finished`)   | `event.pause`              |
| Run aborted / errored                      | `event.pause`              |
| User message (regular)                     | `event.active` (`user`)    |
| Assistant message / tool completion        | `event.active`             |

### Commands handled from Central

| Central frame      | Bridge action                                                  |
|--------------------|----------------------------------------------------------------|
| `remind`           | POST the reminder text into the run (`/runs/:id/follow-up`)   |
| `abort`            | DELETE `/runs/:id`                                            |
| `oc.session.get`   | GET `/runs/:id` (falls back to disk transcript scan)           |
| `oc.session.list`  | Scan `~/.codebuddy/projects/<project>/*.jsonl`                |
| `oc.status.get`    | GET `/daemon/status`                                          |
| `oc.abort`         | DELETE `/runs/:id`                                            |
| `oc.prompt_async`  | POST to `/runs/:id/follow-up`                                 |

## Uninstall

The reverse of install: remove `boss-bridge` from `~/.workbuddy/settings.json`'s
`enabledPlugins`, remove the `openboss-local` entry from
`~/.workbuddy/plugins/known_marketplaces.json`, then `rm -rf` the marketplace
directory. Restart WorkBuddy.

## Layout

```
bridge/workbuddy/
├── manifest.json              # install ops for the existing OpenBoss installer
├── package.json               # npm metadata
├── tsconfig.json              # strict ESM, target ES2022
├── .codebuddy-plugin/
│   └── plugin.json            # WorkBuddy plugin manifest (MCP server entry)
├── src/
│   ├── codebuddy.ts           # HTTP adapter to cbc --serve
│   ├── codebuddy-mcp.ts       # stdio JSON-RPC MCP server (boss, boss_pause)
│   ├── events.ts              # SSE event → FRAME.Event* classifier
│   ├── protocol/protocol.ts   # FRAME constants + envelope types
│   ├── wsclient.ts            # WebSocket client to Central (mirrors openclaw)
│   ├── state.ts               # BridgeState (mirrors openclaw)
│   ├── disposable.ts          # cleanup helper (mirrors openclaw)
│   ├── pause-suppressor.ts    # drop post-pause wrap-up events (mirrors openclaw)
│   ├── reminder-correlation.ts # suppress Central's reminder round-trip
│   └── index.ts               # main entry: --mcp / standalone modes
├── bin/
│   └── boss-bridge.js         # bun-bundled output (gitignored, regenerate)
└── README.md
```

## Versions

- Bridge: `0.1.0` — first MVP. SSE stream subscription works; `listSessions`
  falls back to scanning `~/.codebuddy/projects/`.
- WorkBuddy / CodeBuddy CLI: tracks `cbc --serve` against the documented REST
  endpoints on `www.codebuddy.cn/docs/cli/http-api`. Endpoint shapes are
  stable since the beta; the auth token is read from `~/.codebuddy/settings.json`.
