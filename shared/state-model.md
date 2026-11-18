# OpenBoss Session Sheet State Model

Canonical statement of the rule **Go never compares state names**: the drawn
node flow owns the lifecycle. The state vocabulary and the colour live only in
canvas data; the anti-revive countdown is the sheet service's per-second
decrement of the `Freezing` field the canvas arms and reads. Go stores the row
as written and executes the flow, deriving nothing from a label.

## The lifecycle fields

| field | writer | meaning | readers |
|---|---|---|---|
| `State` | canvas write values | the lifecycle label shown to the user (`working`, `stopped`, …); free text — the canvas may rename or add labels at will | display, canvas conditions |
| `StateColor` | canvas write values | dot colour, written alongside the state; never derived by Go | sheet page, logs; the agent lamp shows the OKLab average of its sessions' colours |
| `Freezing` | canvas write values (arm); the sheet service's 1s sweep (decrement) | anti-revive countdown in seconds; `> 0` = agent activity must not revive the session | canvas conditions, the quiet-deadline gates |

`StateColor` stays a state signal: the only lifecycle-adjacent recolour is a
successful reminder, which repaints the dot warning-orange `#f07900` while the
row remains `working` — red `#f4514f` reads as an error and made a
normally-outputting session look broken, and the colour would linger anyway
(`agent_text_output` never writes `StateColor`), so reminders never paint red.

Every write is a canvas write value — the `<state> 写入值` constants feeding
`Session Sheet` nodes — executed by the node engine. No Go-side lifecycle
vocabulary is left: `stateClass`/`StateClass`, `IsLiveChild` and the old
`Frozen` boolean were deleted together with the Go state writers. A legacy
`stateClass` key on a persisted row is ignored and disappears on the next save.

## The state vocabulary

All state names live on the canvas. Today's factory flow writes `working`,
`subsession_working`, `stopped`, `sick`, `remind_failed`, `deleted`,
`archived`, `parent_archived` and `system_error` from its write constants, and
its conditions compare against the same names (values like
`working;subsession_working`). Renaming or adding states is a canvas-only
edit; nothing in Go hardcodes a label.

### `system_error` — the unanswered-poll terminal state

Three consecutive query errors (the owner eye unreachable / timing out, the
`error` result of Query Eye) make the query-error branch write
`{"State":"system_error","StateColor":"#868686","PollErrorStreak":"0","PollErrorStreakAt":"0"}`.
The first two errors only bump the streak counters (no `State` write): a short
blip keeps the session's current state. The streak fields are reset with the
state so a session the EYE re-reports later starts counting from scratch.

`system_error` is terminal because it is deliberately absent from the
`查询请求常量` poll filter: the poll list is built from that constant, so a
session parked in `system_error` is never queried again — recovery rides on a
fresh EYE report (the revive chain), which writes it back to `working`, or a
manual sheet edit. The state is also in the `终态状态清单`, so the
terminal-grace eviction reclaims a row whose owner never comes back.

### `remind_failed` — the send-failure terminal state

Three consecutive reminder-send failures make the quiet chain write
`{"State":"remind_failed","EndAt":"now","Freezing":"5","StateColor":"#f07900"}`
and the failure count has already reached its cap. `remind_failed` is terminal
for the poll chain too: it is absent from the `查询请求常量` poll filter and
from the poll-ok write-back list (`判断故障状态`), so the 30-second cycle
neither queries it nor resurrects it to `working`. Recovery rides on a fresh
EYE report (the revive chain), which writes it back to `working` and resets
`RemindFailedCount` — the same recovery contract as `system_error`.

Why: a poll `ok` only proves the session still exists (any connected eye on the
host can answer a `session.get` from the host's own store); it does not prove a
reminder can be delivered. A session whose owner eye is gone is answered by a
fallback eye, so the old canvas resurrected it every 30 seconds, the quiet
chain reminded it again, the send failed again and the failure counter grew
without bound (a zombie loop). The failure cap is the evidence that sending
cannot reach the session, so it must not be undone by an existence check.

## Anti-revive freezing

`Freezing` is the canvas-owned anti-revive countdown, carried on the same
`Session Sheet` record. The four write constants that stop/pause a session —
`stopped 写入值`, `兜底停止写入值`, `sick 写入值`, `remind_failed 写入值` —
arm it with `"Freezing":"5"` inside the same JSON value that writes
`State`/`StateColor`/`EndAt`. The 5-second window is a canvas literal: edit it
on the constants, no Go change.

The per-second decrement is engine behavior now, not a canvas branch: the
sheet service's 1s sweep (`SweepFreezing`, wired to the app's ticker) walks the
sheet and decrements every row whose `Freezing > 0` by 1, clamping at 0. Go
touches only the field's numeric semantics — never a state name — and the
countdown travels with the sheet mirror, so a restart resumes from the last
persisted value instead of recomputing or re-arming it. The canvas keeps only
the two ends: it arms the field (the terminal write values) and reads it (the
gates).

While `Freezing > 0`:

- agent-side tool calls (`agent_tool_call`) are dropped by the entry-1 gate
  `判断是否冷冻（入口门）` — the session is not revived;
- a real user message (`user_text_input`) takes the `判断是否用户消息` branch,
  which routes straight to the revive path, past the freeze gate;
- host delete / idle / abort signals are unaffected (they never run through
  the revive chain).

The revive chain splits by event type on the canvas:

- `agent_text_output` never revives. It runs `刷新活动（不复活）`, a
  `Session Sheet` write that refreshes `LastValidAt` / `SessionName` / `Model` /
  `ParentSessionID` / `RemindFailedCount` and never writes `State`/`StateColor`,
  so a stopped session stays stopped when the
  agent's trailing text arrives (the boss_stop turn always ends with text
  output, often after the 5-second window). It deliberately does **not** touch
  `ReminderedCount`: only real user input and tool calls restart the reminder
  episode, so a quiet-but-chatty session still exhausts its reminders. When the
  sheet has never seen the
  session, the same write creates the row and stamps the new-session default
  `working` — a first stamp, not a write-back to an existing record;
- `agent_tool_call` revives through the freeze gate above: dropped while
  `Freezing > 0` (the stop and the same-turn tool call race), revived to
  `working` otherwise — a tool call is real agent activity, so it may revive
  a stopped session once the freeze window has passed;
- `user_text_input` always revives.

`agent_system_info` (the host's system notice for a failed turn / provider
error) matches no rule in the distribution condition: the canvas writes
nothing — no clock refresh, no reminder-count reset, no revive. Center records
it as `Session 系统信息` in the activity log only, so a failing session keeps
accruing quiet time (and reminders) until it exhausts them.

Both quiet-deadline conditions (`判断静默达标`, `判断静默截止`) read
`Freezing = 0`, so a freezing session cannot be reminded or failed by the
deadline; the next non-frozen sweep tick picks it up.

## Waiting on a subsession — `subsession_working` and the quiet clock

The 1s sweep reconciles every row against its live children (`检查子会话` —
the direct children whose `State` is `working` or `subsession_working`):

- a parent with at least one live child is written `subsession_working`
  (`标记 subsession_working`) — but only from `working`, `subsession_working`,
  `stopped`, `sick` or `remind_failed`, so a stopped parent waiting on a child
  is not left stopped;
- a parent whose state is already `subsession_working` and that has no live
  child left is written back to `working` (`退回 working`).

The routing, not the state name, is what keeps a waiting parent out of the
reminder chain: `判断静默达标` and its deadline pre-gate are reached only
through the `other` exit of `是否有活跃子`, so a row with a live child never
reaches them at all. The invariant to preserve when editing either list:
**every state the quiet gate accepts (`State = working`) must also appear in
`是否有活跃子`'s state list**, otherwise a waiting parent in that state would
fall through to the quiet chain with the child still running.

The write-back to `working` must reset the quiet clock in the same write
(`退回 working` carries `LastValidAt: now`). A parent that waits on a child
emits no activity frames of its own, so its `LastValidAt` stays at the moment
it handed over; the `subsession_working` label only *masks* the quiet gate, it
does not stop or restart the clock. Without the reset the whole child-work
window counts as the parent's quiet time, and the moment the child leaves the
live set (its own `boss_stop` / `sick` / `remind_failed`, which can land
minutes before the child actually finishes) the mask drops and an
already-expired clock fires a reminder on the very next tick. The reset makes
the clock start when the parent stops waiting: the waiting window is never
counted, and a genuinely idle parent is still reminded `QuietSeconds` later.

The quiet threshold is read from the row, never from an external port. Both
gates of the quiet chain compare Go derived fields, computed per row at snapshot
time:

- the deadline pre-gate (`判断静默截止`) compares `quietDeadlineDue` —
  `LastActivityAgo >= QuietSeconds`: the row's own activity clock has reached
  the row's own threshold;
- the reminder gate (`判断静默达标`) compares `quietDue` — `quietDeadlineDue`
  **and** `sinceLastRemindSec >= QuietSeconds`: the deadline is also past the
  reminder cooldown.

Every external comparison port that used to feed these gates (`in:value:0:3` /
`in:value:0:5`, and the last one `in:value:0:0` that fed the deadline pre-gate
from `取静默阈值`) is removed from the canvas, and the `取静默阈值` card itself
is gone: with both decisions derived it had no consumer left (the first-write
duty is the `判断静默未设` → `静默默认值` → `设默认静默 300 秒` chain, which
reads `QuietSeconds` from the packet and writes the constant directly).

Why Go derives it: the sweep is a per-element foreach, and a consumer queued by
an upstream gate (`判断静默达标`, queued only when the deadline pre-gate
`判断静默截止` fires) runs after every element has been dispatched. An external
value port is written per element and overwritten by the next row's `Extract`,
so the deferred consumer read the *last* row's `QuietSeconds`. The deadline
pre-gate itself was queued in the same element block as its `Extract`, so it
read the right value — but only because the edge order happened to run the
`Extract` first; with the gate's edge first it read the *previous* row's
threshold, the deadline was missed and the reminder silently never fired (the
gate is only reached through it). With the factory default (every row 300) both
defects were invisible; with per-session `/boss N` overrides the effective
threshold followed a neighbour row (a late, early or missing reminder). The
derived fields come from the row's own snapshot, so a decision can never cross
rows and no edge order can change it.

An invalid threshold — `<= 0`, including a never-written empty value — is
treated as missing data: both `quietDeadlineDue` and `quietDue` are false, so
the sweep skips the reminder on that tick and the row waits for the default
write. The write side is canvas data too: `判断静默未设` matches
`QuietSeconds <= 0` **or** empty (a two-condition `any` rule), so the
`静默默认值` constant (`300`) is written only while the row has no usable
threshold — a row that already carries a positive value is never overwritten.

## Trigger scopes — the workflow root

Every executable branch hangs off a trigger container (`Trigger Scope`), and
the engine recognises triggers by role (`role = trigger` with
`triggerKind = timer | event`), never by name. There are two kinds:

- **`Trigger: Eye Event`** fires when an EYE event arrives; the event package
  is the run context of that fire and only its `Eye Event Info` member inside
  the container can read it (other members get an empty package).
- **`Trigger: Timer`** fires on the container's own period — the
  `periodSeconds` config on the container card (`values.periodSeconds`, 1s/30s
  in the factory flow) — and delivers no business fields; the fire itself is
  the execution signal.

A trigger container *is* the workflow root: a fire runs its direct root
members. Nodes outside every trigger container never execute — the UI marks
them red with 「不在触发器内，不会执行」. The old standalone Timer / EyeEvent
placeable node types are gone from the palette (the engine keeps an internal
name fallback only for pre-trigger saves).

## Feature markers and stale-canvas rebuild

A saved canvas declares the lifecycle branches it carries in a top-level
`features` array. Six markers are required, with identical literals on both
sides (`center/internal/topologystore/stale.go` ↔
`web/src/components/node/layout.ts`):

- `deleted-branch` — session_deleted → deleted branch;
- `freeze-countdown` — the canvas's `Freezing` arm/read contract (write `5`,
  read `0`); the per-second decrement itself runs in the sheet service;
- `deadline-trigger` — the quiet-deadline reminder gate;
- `trigger-scopes` — workflows rooted in trigger containers; a canvas without
  them would run nothing;
- `remind-failed-terminal` — a `remind_failed` that hit the send-failure cap is
  terminal (not polled, not revived by poll ok; recovery goes through the EYE
  report), so an old canvas can no longer write it back to `working` every
  30 s and re-remind into a zombie loop;
- `poll-heal-system-error-only` — poll ok only heals the query-fault state
  `system_error` (see the boundary paragraph below).

Save gate: an incoming canvas missing any marker is rejected (422,
「画布缺少必需模块：…（请刷新页面以载入新版画布）」). Load gate: a stored
canvas missing any marker is backed up first (the whole prior file to
`<path>.bak-<YYYYMMDD-HHMMSS>`, numeric suffix on collision) and then rebuilt
from the embedded factory default; the user's 「设为默认拓扑」 snapshot is
cleared so the factory default takes over. A failed backup aborts the rebuild
rather than destroying data, and a successful rebuild is persisted immediately,
so it does not churn on later loads.

Poll-ok's proof boundary: a successful 30-second poll proves exactly one thing —
the session can still be opened through its EYE. That supports healing the
query-fault state `system_error` (its cause was "poll couldn't reach the
session"). It does NOT prove that a delivery problem went away, so `sick` (the
remind-failure-capped state), `deleted`, `archived` and `parent_archived` stay
put on poll ok: `remind_failed`'s recovery path is a send success, `deleted`'s
and `archived`'s is the EYE report chain, not a query that happens to find the
row.

The browser carries the same two gates, and neither may leave the user stuck:

- loading a stored canvas that fails the checks (missing marker / incompatible
  `layoutV` / unparseable) backs it up as a named version first (best effort;
  a failed backup aborts the rebuild) and then rebuilds from the server's
  default canvas with a notice; the banner's 「刷新并重建」 re-enters the same
  path with a sessionStorage flag and rebuilds even when the checks would pass;
- a save rejected with 422 stops the auto-save loop (no retry spam) and raises
  a canvas banner with two exits: 「刷新页面」 (reload into the current bundle)
  and 「刷新并重建」 (back up the in-page canvas as a version, reload, rebuild
  from the factory default).

Deploy skew is a separate trap: a center binary that embeds a web bundle older
than its own required markers serves a client whose every save is rejected —
refreshing and unregistering the service worker cannot help, because the stale
bundle is what the server itself ships. The web build therefore stamps
`dist/build-info.json` (`layoutV` + `features`); the center logs a loud warning
at startup when the embedded stamp lacks a required marker, and
`webui_buildinfo_test.go` fails the build if the embed is stale. The build
pipeline (`scripts/project.sh`) rebuilds the web bundle whenever `web/src` is
newer than `web/dist` before embedding it.

A `features` list is used instead of another layout-version bump because today's
stale and good saves can share `layoutV`; a later canvas capability appends a
marker here instead of churning the version.

## Ownership

1. **The canvas decides** `State` and `StateColor`, arms and reads `Freezing`,
   and every transition between states; the sheet service only decrements
   `Freezing` once per second. Users may rename or add states freely; the
   engine only executes the drawn write values.
2. **Go never compares a state name** and holds no class table. It dispatches
   events into the canvas (activity, `session_deleted`, reminder outcomes,
   poll results) — the canvas decides what they write.
3. **Cleanup is two things only.** (a) The user's single header action — clear
   all sessions of the selected agent (empty agent = every agent) — removes
   every row of that agent, running sessions included, because it only drops
   data and never touches lifecycle state. (b) The canvas's own terminal-grace
   eviction: `判断终态宽限` deletes a row whose state is in the editable
   `终态状态清单` and whose idle time exceeds the editable `终态宽限秒数`.
4. **Reminders/quiet timing**: the drawn deadline gates decide when a session
   becomes eligible; both read `Freezing = 0`, and both compare row-derived
   thresholds (`quietDeadlineDue` / `quietDue`) — never an external value port.

## Adding or renaming a state

1. Edit the write constants in the flow — the `<state> 写入值` constants
   feeding the `Session Sheet` write nodes; there is no class to keep in sync
   and no Go change to make.
2. Teach the canvas the new name wherever it is matched: condition values
   (e.g. `working;subsession_working`) and, for terminal states, the
   `终态状态清单` constant.
3. Nothing is carried into Go — the engine reads only the drawn flow.

This file is the canonical statement of "Go never compares state names".
