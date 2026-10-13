# OpenBoss Session Sheet State Model

Canonical statement of the rule **Go never compares state names**: the drawn node
flow owns the lifecycle label, Center acts only on the class property beside it.

## The lifecycle fields

| field | writer | meaning | readers |
|---|---|---|---|
| `state` | canvas only | the lifecycle label shown to the user (`working`, `stopped`, …) | display, canvas conditions |
| `stateColor` | canvas only | dot colour, written alongside the state; never derived by Go | sheet page, logs |
| `stateClass` | canvas only | the classification Go may act on: `active` / `waiting` / `terminal` | quiet eligibility, child liveness |
| `freezing` | canvas only | anti-revive countdown in seconds; `> 0` = agent activity must not revive the session | canvas only — Go never reads it |

`state` is free text: the canvas may rename or add labels at will. The canvas
writes the three lifecycle fields together, in one write-node value.

## State classes

| class | meaning | state names today | Go reads it for |
|---|---|---|---|
| `active` | running; participates in quiet/reminder timing | `working` | quiet-deadline eligibility |
| `waiting` | a parent whose children are still running | `subsession_working` | a child still counts as live for freezing |
| `terminal` | finished | `stopped`, `remind_failed`, `system_error`, `deleted`, `archived`, `parent_archived` | nothing in Go — the class is canvas-only: it arms the flow's terminal-grace eviction |
| *(empty)* | no class: neither active, live-child nor terminal | `sick` (in neither frozen list) | nothing |

The canvas always writes one of the three for the states it manages; empty is a
migration artefact, not a fourth class. `sick` stops its clock and carries no
class today — give it one when the flow next touches it.

## Anti-revive freezing

`freezing` is the canvas-owned anti-revive countdown, carried on the same
`Session Sheet` record. The four write constants that stop/pause a session —
`stopped 写入值`, `兜底停止写入值`, `sick 写入值`, `remind_failed 写入值` —
arm it with `"Freezing":"5"` inside the same JSON value that writes
`State`/`StateClass`/`EndAt`. The 5-second window is a canvas literal: edit it
on the constant, no Go change.

While `freezing > 0`:

- agent-side activity (`agent_tool_call`, `agent_text_output`) is dropped by
  the entry-1 condition `判断是否冷冻` — the session is not revived;
- a real user message (`user_text_input`) still revives it: the entry-1 event
  split routes user messages straight to the revive path, past the freeze
  check;
- host delete / idle / abort signals are unaffected (they never run through
  the revive chain).

The 1s sweep chain (`判断是否冷冻` → the `冷冻递减` write node with value
`{"Freezing":"-1"}`) decrements the field every tick; the condition only fires
while it is `> 0`, so the countdown clamps at 0 and stops writing there.

The v2 anti-revive gate no longer inspects state names: the former Go check
(`activeEventSuppressed`, which compared `State` against
`stopped`/`sick`/`remind_failed`) is gone. Freezing is an explicit canvas
field rather than a name convention, so renaming or adding states cannot
re-enable an accidental revival.

## Ownership

1. **The canvas decides** `state`, `stateColor` and `stateClass`
   (`center/internal/topologystore/default-flow.json` plus
   `center/internal/nodelogic/**`). Users may rename or add states freely, as
   long as the write node writes the class next to the state.
2. **Go never compares a state name.** Center reads `stateClass` (via the sheet
   helper) for exactly two things: quiet-deadline eligibility (`active`) and
   whether a child is still live for freezing (`active`/`waiting`). Cleanup is
   deliberately not one of them: Center has no notion of which states are
   "finished", so no state name — and no class — decides what cleanup removes.
3. **Cleanup is two things only.** (a) The user's single header action — clear
   all sessions of the selected agent (empty agent = every agent) — removes
   every row of that agent, running sessions included, because it only drops
   data and never touches lifecycle state. (b) The canvas's own terminal-grace
   eviction: a `terminal`-class row with no activity for the grace seconds is
   evicted by the flow. Both the flow's state list and its grace seconds are
   editable constants on the canvas.
4. **Reminders/quiet timing**: the drawn flow decides when a session becomes
   eligible; Go only schedules the timer from the class property.

## Adding or renaming a state

1. Edit the write node in the flow — the `<state> 写入值` constant feeding the
   `Session Sheet` write nodes — so it writes `State`, `StateColor` and
   `StateClass` in one JSON value.
2. Keep the class in sync: renaming `working` to anything else still writes
   `"StateClass":"active"`.
3. Update the flow's editable constants: the state list constant
   (`查询请求常量`) and the grace seconds used by `判断终态宽限`.
4. Carry the same default into `center/internal/nodelogic/**` (the flow is
   generated from those node defaults plus the canvas) — no change in Go.

## Class backfill

Go holds no session-state vocabulary: it never derives a class from a state
name — the name→class mapping that used to live in Go was deleted together
with the Go-side state writers. An empty `stateClass` therefore only means "the
canvas has not stamped this row yet": a row persisted before the class field
existed, or a row the sweep has not reached.

The canvas's 1-second sweep backfills such a row from its own state lists — the
`类别回填` chain (`判断类别未设` → `判断状态类别` →
`回填终态类别` / `回填在跑类别` / `回填等待类别`), fed by the editable
`终态状态清单` / `在跑状态清单` / `等待状态清单` constants and the matching
`类别写入值` write values. A state that is in no list (`sick`, or a renamed
state the lists have not been taught) keeps an empty class until the flow is
given a list entry for it; the next write of that row puts the class beside the
state as usual.

This file is the canonical statement of "Go never compares state names".
