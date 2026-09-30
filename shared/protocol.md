# OpenBoss WebSocket Protocol (v1)

All frames are JSON objects. Bidirectional, single WebSocket connection per Bridge.

## Frame envelope

```
{
  "type": "<message-type>",
  "id": "<uuid>",         // optional, used for request/response correlation
  "ts": 1731302400,       // unix seconds
  "payload": { ... }
}
```

## Bridge → Center

| type              | payload                                                          |
|-------------------|------------------------------------------------------------------|
| `register`        | `{ bridgeInstanceID, hostID, groupingMode, bridgePID, bridgeStartedAtMs, bridgeID, agentProcessPID?, version, project, directory, worktree, serverUrl, opencodeVersion, abilities, nonce }` |
| `heartbeat`       | `{}`                                                              |
| `unregister`      | `{ reason }`                                                      |
| `event.active`    | `{ sessionID, parentSessionID?, sessionName?, directory?, user?, tool?, toolName?, model? }` |
| `event.pause`     | `{ sessionID }`                                                   |
| `event.abort`     | `{ sessionID, directory? }`                                      |
| `event.idle`      | `{ sessionID, directory? }`                                      |
| `event.deleted`   | `{ sessionID, directory? }`                                      |
| `event.command`   | `{ sessionID, command, args }`                                    |
| `tool.boss`       | `{ sessionID, minutes }`                                          |
| `tool.boss_pause` | `{ sessionID }`                                                   |
| `oc.session`      | `{ requestID, session: { id, title, parentID?, time? } }`          |
| `oc.status`       | `{ requestID, status: { ... } | null }`                            |
| `oc.aborted`      | `{ sessionID, requestID }`                                        |
| `oc.prompted`     | `{ sessionID, requestID }`                                        |
| `error`           | `{ code, message, context? }`                                     |

## Center → Bridge

| type              | payload                                                          |
|-------------------|------------------------------------------------------------------|
| `welcome`         | `{ sessionID: "<bridge-session-token>" }`                         |
| `remind`          | `{ sessionID, text }`                                             |
| `abort`           | `{ sessionID }`                                                   |
| `oc.session.get`  | `{ requestID, sessionID }`                                        |
| `oc.status.get`   | `{ requestID }`                                                   |
| `oc.session.list` | `{ requestID }`                                                   |
| `oc.abort`        | `{ sessionID, requestID }`                                        |
| `oc.prompt_async` | `{ sessionID, parts, noReply?, requestID }`                       |
| `error`           | `{ code, message, context? }`                                     |

## Conventions

- `register` is the first frame Bridge sends; Center responds with `welcome`.
- `hostID` is a UUID persisted at `~/.openboss/host-id`. During migration, the legacy `~/.wogo/host-id` is copied without being removed. It identifies the host, not a particular Bridge or Agent process.
- `bridgePID` is the Bridge process PID. `agentProcessPID`, when supplied, is the PID of the Agent process that the Bridge serves. They are distinct fields and must not be substituted for one another.
- `bridgeStartedAtMs` is the Bridge process start time in Unix milliseconds. `bridgeID` is derived exactly as `${hostID}_${bridgePID}_${bridgeStartedAtMs}` and identifies one Bridge process incarnation.
- `groupingMode` is Center's policy for the registered agent: `opencode` uses `by_process`; `chatgpt`, `workbuddy`, and `openclaw` use `by_host`; other agents default to `by_process`. Center normalizes the value from the agent policy rather than trusting a Bridge-supplied policy.
- A `by_process` group selects one `bridgePID` within an exact `agent + hostID` group. A `by_host` group selects the exact `agent + hostID` group as a whole, and ignores the requested PID. There is no universal PID-selection rule and no broad location or LAN fallback.
- All `oc.*` frames use `requestID` for correlation. Bridge responds with the matching `oc.*` result.
- Heartbeat interval: 10–15s. Center lease timeout: 30s without heartbeat.
- `bridgeInstanceID` must change across restarts; nonce adds entropy.
- `event.active.parentSessionID`, when present, is the session's immediate parent (the same field name the Session Sheet column uses). Only this single fact is reported; Center and the UI derive the full ancestor chain by walking these parent links. Legacy bridges may still send `parentID` or a root-first `ancestors` chain — Center resolves the direct parent with the precedence parentSessionID → parentID → last ancestor.
- Bridges translate Agent-native signals into these public facts. Center alone decides monitoring state and sends any Session-changing command back to the owning Bridge.
- `event.abort` reports an observed native interruption; `event.idle` reports a completed run waiting for input; `event.deleted` reports a native session deletion.

## Session serving bridge and hook attribution

- The first selected Bridge that observes a session becomes its serving bridge. Subsequent lifecycle events from other Bridges are retained as observations but do not replace the serving bridge immediately.
- If the serving bridge disconnects, Center keeps that serving role during the disconnect debounce, 10 seconds by default. Afterward, Center may promote the latest observation from a connected Bridge in the same Bridge group. A connected but stale serving bridge may likewise be replaced after the observation-stale interval, 300 seconds by default.
- Session-scoped commands go only to the current selected serving bridge. If no serving bridge exists or delivery fails, the operation returns `no bridge`; it does not route through stale directory, agent, process, or location metadata.
- Lifecycle HTTP hooks may attribute their source with `{ hostID, bridgeID, sourceBridgeID?, bridgePID, bridgeStartedAtMs, agentProcessPID? }`. `sourceBridgeID` is a compatibility alias for `bridgeID`.
- A hook source claim is accepted only when `hostID`, `bridgeID` or `sourceBridgeID`, `bridgePID`, and `bridgeStartedAtMs` are all present; its derived `bridgeID` and all supplied registration fields must exactly match a live Bridge for the same agent. If `agentProcessPID` is supplied, it must also match. Incomplete or unmatched claims do not fall back to arbitrary Bridge metadata.
