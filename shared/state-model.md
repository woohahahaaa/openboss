# OpenBoss Session Sheet State Model

Canonical statement of the rule **Go never compares state names**: the drawn node
flow owns the lifecycle label, Center acts only on the class property beside it.

## The three lifecycle fields

| field | writer | meaning | readers |
|---|---|---|---|
| `state` | canvas only | the lifecycle label shown to the user (`working`, `stopped`, …) | display, canvas conditions |
| `stateColor` | canvas only | dot colour, written alongside the state; never derived by Go | sheet page, logs |
| `stateClass` | canvas only | the classification Go may act on: `active` / `waiting` / `terminal` | quiet eligibility, child liveness, purge |

`state` is free text: the canvas may rename or add labels at will. The canvas
writes the three fields together, in one write-node value.

## State classes

| class | meaning | state names today | Go reads it for |
|---|---|---|---|
| `active` | running; participates in quiet/reminder timing | `working` | quiet-deadline eligibility |
| `waiting` | a parent whose children are still running | `subsession_working` | a child still counts as live for freezing |
| `terminal` | finished | `stopped`, `remind_failed`, `system_error`, `deleted`, `archived`, `parent_archived` | purge / cleanup |
| *(empty)* | no class: neither active, live-child nor terminal | `sick` (in neither frozen list) | nothing |

The canvas always writes one of the three for the states it manages; empty is a
migration artefact, not a fourth class. `sick` stops its clock but is not purged,
so it carries no class today — give it one when the flow next touches it.

## Ownership

1. **The canvas decides** `state`, `stateColor` and `stateClass`
   (`center/internal/topologystore/default-flow.json` plus
   `center/internal/nodelogic/**`). Users may rename or add states freely, as
   long as the write node writes the class next to the state.
2. **Go never compares a state name.** Center reads `stateClass` (via the sheet
   helper) for the three things it still needs: quiet-deadline eligibility
   (`active`), whether a child is still live for freezing (`active`/`waiting`),
   and whether a row counts as finished for purge (`terminal`).
3. **Eviction/reclaim belongs to the flow**, not Go: a terminal-class row with no
   activity for the grace seconds is evicted by the canvas. Both the flow's state
   list and its grace seconds are editable constants on the canvas.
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

## Migration fallback

An empty `stateClass` (a row persisted before the field existed) is derived by
Center from the known state names: `working` → `active`; `subsession_working` →
`waiting`; `stopped`, `remind_failed`, `system_error`, `deleted`, `archived`,
`parent_archived` → `terminal`. The canvas rewrites the class the next time it
writes that row. The fallback exists only for un-migrated rows: a new or renamed
state gets its class from the canvas.

This file is the canonical statement of "Go never compares state names".
