# WOGO WebSocket Protocol (v1)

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

## Bridge → Central

| type              | payload                                                          |
|-------------------|------------------------------------------------------------------|
| `register`        | `{ bridgeInstanceID, version, project, directory, worktree, serverUrl, opencodeVersion, abilities, nonce }` |
| `heartbeat`       | `{}`                                                              |
| `unregister`      | `{ reason }`                                                      |
| `event.active`    | `{ sessionID, parentID?, ancestors?, sessionName?, directory?, user?, tool? }` |
| `event.pause`     | `{ sessionID }`                                                   |
| `event.abort`     | `{ sessionID, directory? }`                                      |
| `event.idle`      | `{ sessionID, directory? }`                                      |
| `event.deleted`   | `{ sessionID, directory? }`                                      |
| `event.command`   | `{ sessionID, command, args }`                                    |
| `tool.wogo`       | `{ sessionID, minutes }`                                          |
| `tool.wogo_pause` | `{ sessionID }`                                                   |
| `oc.session`      | `{ requestID, session: { id, title, parentID?, time? } }`          |
| `oc.status`       | `{ requestID, status: { ... } | null }`                            |
| `oc.aborted`      | `{ sessionID, requestID }`                                        |
| `oc.prompted`     | `{ sessionID, requestID }`                                        |
| `error`           | `{ code, message, context? }`                                     |

## Central → Bridge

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

- `register` is the first frame Bridge sends; Central responds with `welcome`.
- All `oc.*` frames use `requestID` for correlation. Bridge responds with the matching `oc.*` result.
- Heartbeat interval: 10–15s. Central lease timeout: 30s without heartbeat.
- `bridgeInstanceID` must change across restarts; nonce adds entropy.
- `event.active.ancestors`, when present, lists the full ancestor chain root-first; the last element is the session's immediate parent. Central uses this to walk the chain in one shot, falling back to `parentID` when absent.
- Bridges translate Agent-native signals into these public facts. Central alone decides monitoring state and sends any Session-changing command back to the owning Bridge.
- `event.abort` reports an observed native interruption; `event.idle` reports a completed run waiting for input; `event.deleted` reports a native session deletion.
