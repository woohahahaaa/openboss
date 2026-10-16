# OpenBoss EYE ↔ Center Protocol

All frames are JSON. One WebSocket connection per eye (agent plugin instance).

## Frame shapes

**EYE → Center — unified envelope** (every session, tool and reply message):

```json
{
  "time": 1731302400123,        // unix milliseconds (required)
  "host": "<hostID>",           // required
  "agentType": "opencode",      // required (opencode | workbuddy | claude | chatgpt | deepseek-harness | …)
  "sessionID": "ses_…",         // session-scoped frames only
  "sessionName": "…",           // optional display title
  "projectName": "…",           // optional human-readable project/workspace name
  "eyeID": "<hostID>_<agentPID>_<projectSlot>",  // reporting eye's identity (see Identity); informational — Center records the connection's registered eyeID
  "event": { "type": "<type>", "detail": { … }, "status": "success|failure" }
}
```

`time`, `host`, `agentType`, `event.type` and a non-null `event.detail` are required; a
frame missing any of them is rejected. `event.status` is present on `ack`/`error`.

**Center → EYE — command frame** (unchanged legacy shape; commands still use it):

```json
{ "type": "oc.session.get", "id": "<requestID>", "ts": 1731302400, "payload": { … } }
```

**Replies** are unified envelopes: `ack` (status `success`,
`detail = { taskType, requestID, … }`) or `error` (status `failure`,
`detail = { reason, message?, context?, requestID? }`, plus the envelope `sessionID`
when the failing command targeted a session). `taskType` + `requestID` correlate the
reply with the command's `id`.

## EYE → Center events

| type | detail | notes |
|---|---|---|
| `register` | see Register detail below | first frame of every connection |
| `heartbeat` | `{}` | every 12s; Center's lease reaps after 30s of silence |
| `unregister` | `{ reason? }` | best-effort on plugin dispose |
| `user_text_input` | `{ model?, directory?, parentSessionID?, updatedAt? }` | genuine user message; revives a stopped session |
| `user_command` | — | no host sends it today; reserved for observed user-issued commands |
| `agent_text_output` | `{ model?, directory?, parentSessionID?, updatedAt? }` | agent produced text; refreshes the session, never revives a stopped one |
| `agent_system_info` | `{ reason?, message?, directory? }` | agent host's system notice (failed turn / provider error); log-only — never refreshes the quiet clock and never resets the reminder episode |
| `agent_tool_call` | `{ toolName?, model?, directory?, parentSessionID?, updatedAt? }` | agent called a tool; `boss`/`boss_stop`/`boss_progress` never revive a stopped session |
| `session_idle` | `{ directory? }` | run finished, waiting for input |
| `session_abort` | `{ directory? }` | native interruption observed |
| `session_deleted` | `{ directory? }` | native session deletion observed |
| `boss_quiet` | `{ minutes, directory? }` | `boss` tool: quiet-threshold report |
| `boss_stop` | `{ requestID, directory?, worktree? }` | `boss` tool: session finished / blocked |
| `boss_progress` | `{ progressPercent?, remainingSeconds?, directory? }` | `boss` tool: progress estimate |
| `ack` | `{ taskType, requestID, … }` | success receipt for a Center command |
| `error` | `{ reason, message?, context?, requestID? }` | capability failure / unsupported |
| `debug` | `{ source, event, kind, sessionID?, requestID?, detail?, durationMs? }` | opt-in (OPENBOSS_EYE_DEBUG=1); identifiers truncated |

`sessionID` is required on every session-scoped type; `sessionName`, `projectName` and
`eyeID` ride along when the host knows them.

### Register detail

```json
{
  "name": "EYE",                    // compatibility-gate key (must equal the Center policy name)
  "eyeInstanceID": "<uuid>",        // stable per agent per host (~/.<agent>/<agent>/eye-instance.id)
  "eyeID": "<hostID>_<agentPID>_<projectSlot>",
  "groupingMode": "by_host",
  "eyeStartedAtMs": 1791711007832,  // process start estimate (still reported)
  "version": "0.2.34",              // must be >= compatible.json minCompatible
  "abilities": ["events.active", "tools.boss", "oc.session.get", "…"],
  "directory": "/path/to/workspace",
  "project": "<host's own project id, when it has one>",
  "worktree": "/path/tag", "serverUrl": "", "opencodeVersion": "",
  "agentPID": 10186,                // process that owns this connection (legacy key: eyePID)
  "eyeProcessId": 10186, "parentProcessId": 1000, "agentProcessPID": 10186,
  "nonce": "<uuid>", "token": "<center-token when readable>"
}
```

Center replies with a `welcome` command frame.

## Center → EYE commands

| type | payload | ack |
|---|---|---|
| `oc.session.get` | `{ requestID, sessionID }` | `{ taskType, requestID, session? }` — absent session = the asking eye's verdict |
| `oc.session.list` | `{ requestID }` | `{ taskType, requestID, sessions: [] }` |
| `oc.status.get` | `{ requestID }` | `{ taskType, requestID, status: { busy: { … } } }` |
| `send.message` | `{ sessionID, taskID, type, content, extend? }` | `{ taskType, requestID, sessionID, taskID, type, eyeInstanceID }` |
| `agent.md.set` | `{ content, taskID? }` | `{ taskType, requestID, path, written, replaced, taskID }` |
| `agent.md.check` | `{}` | `{ taskType, requestID, path, missing, hash?, content? }` |
| `welcome` | reserved | — |

`taskType` values: `send.message`, `boss_stop`, `oc.session.get`, `oc.session.list`,
`oc.status.get`, `agent.md.set`, `agent.md.check`. `send.message.type` is the task
flavour (`reminder`, `test`, …); `extend` carries type-specific fields (e.g. reminder
`suppressUntil`, `forceReminder`).

## Identity

- `hostID` — UUID persisted at `~/.openboss/host-id`; identifies the machine.
- `agentPID` — the process that owns the connection: the agent software's own process
  for an in-process eye plugin (opencode/workbuddy/deepseek-harness), the hook
  forwarder's process for hook-attributed hosts. An eye has no process of its own.
  Wire key renamed from `eyePID`; Center still accepts the legacy `eyePID` key.
- `eyeID` — `${hostID}_${agentPID}_${projectSlot}`:
  - `projectSlot` is the eye's workspace key: `-` when the host has no project concept
    (process-scoped eye: deepseek-harness), `hostID_-1_-1` for the hosts that
    pin the NOT_PAIRABLE sentinel (claude, chatgpt, workbuddy), otherwise the host's
    project/workspace id with every character outside `[A-Za-z0-9._-]` replaced by `-`
    (opencode: `location.project.id`). The rule is frozen: changing it renames every eye.
  - Eyes that predate the field (no `eyeID` sent) are derived by Center as
    `${hostID}_${agentPID}_${eyeStartedAtMs}`.
  - One workspace = one eye identity; a plugin reload inside the same process keeps it,
    a process restart gets a new one.
- `eyeInstanceID` — stable per agent per host across reconnects; Center uses it (plus the
  agent name) to recognize the same plugin process.

## Grouping and selection

- `groupingMode` is Center's per-agent policy, not a host claim: `by_host` for opencode,
  workbuddy, claude, chatgpt; `by_process` otherwise.
- A `by_process` group selects one `agentPID` inside an exact `agent + hostID` group.
- A `by_host` group selects the whole `agent + hostID` group. Every connection of a
  selected group passes the selection gate, so a host running several workspaces in one
  process holds several eyes at once (one identity per workspace).

## Session ownership and routing

- An **accepted** session observation records the reporting connection's identity
  (its *registered* `eyeID` — a frame-level `eyeID` claim never overrides what the eye
  registered with) on the Session Sheet (`eyeID` column). **The latest accepted reporter
  owns the session.**
- Hook-reported sessions are attributed the same way: a hook source claim is matched
  against a registered eye by `hostID` + `eyeID` (the process fields are verified when the
  claim carries them), and the matched eye's identity is recorded. Hook-attributed hosts
  claim their pinned identity (`hostID_-1_-1`), which is their single connection.
- Session-scoped requests (polls, reminders, messages, stop) go to the recorded owner eye
  first, and to that ONE connection.
- Only the owner's verdict is authoritative: an owner's `oc.session.get` ack without a
  session means *not found*, and an owner's error reply is final (no other eye is asked).
- If no owner is recorded (session predates the field) the legacy resolution applies:
  the eye the session last communicated with, then the eye whose registered `directory`
  matches the session's, then the group.
- If the owner is not connected — or is no longer the selected process — the lookup is
  retried once per second, five attempts in total, and then falls back to a connected eye
  of the same agent process (same `hostID_agentPID` prefix, different project slot,
  preferring a matching `directory`); that eye is written back as the session's binding,
  but only as a **best effort** one: a found session is used, but a "not found" is not —
  Center keeps the session's state and reports `session owner eye did not answer` instead of
  deleting it. A session whose owner never returns therefore stays on the sheet (a reclaim
  rule is not implemented yet).
- Lifecycle HTTP hooks may attribute their source with
  `{ hostID, eyeID, sourceEyeID?, agentPID, eyeStartedAtMs?, agentProcessPID? }`
  (`sourceEyeID` aliases `eyeID`; `eyePID` aliases `agentPID`). An accepted claim must
  match a registered eye exactly; incomplete or unmatched claims never fall back to
  arbitrary eye metadata.

## Conventions

- Heartbeat every 12s; Center's lease expires a silent connection after 30s; a
  disconnected eye stays visible in the UI for `eyeDisplayRetentionSec` (60s default).
- Correlated commands: the EYE times out after 30s and reports an `error`; Center
  distinguishes a transport failure (send/timeout, retryable against another eye) from a
  delivered error reply (final).
- The compatibility gate keys on the register `name` (`EYE`) and `version`
  (`EYE/_compatible/compatible.json`, mirrored into the Center binary): name must match
  exactly, version must be >= `minCompatible`.
- Reconnect uses exponential backoff 0.5s → 30s; a re-register is idempotent and
  re-derives all routing from the frames that follow.
- `groupingMode`, `agentPID`/`eyePID`, `eyeID` and `abilities` are advisory inputs: Center
  normalizes `groupingMode` from its own policy and never trusts a claim over its own
  state.
