Single OpenBoss monitoring tool. Choose what to do with the `action` argument.

## 1. How to use it

- action "stop": tell OpenBoss Center that this session (and any child sessions it spawned) are finished or blocked on user input. Center removes the session from the activity sheet; the per-session threshold override is preserved so the next rebuild uses the same value. Takes no other arguments. If you cannot call tools, sending a standalone line `boss_stop` (alone on its line, case-insensitive, no other text) in the conversation works as a fallback.
- action "progress": report your own estimate of the current task's progress to OpenBoss Center. Call it proactively while a long-running task is in progress, roughly every few minutes or whenever the estimate changes materially. Optional numeric arguments: progressPercent (0..100, how complete the task is) and remainingSeconds (how much time is left); send whichever you know — if you only know one, send just that field. For quick or simple projects that need no progress tracking, pass the action with neither field. Report 100% / remaining 0 when the task is fully done; keep estimates conservative — never inflate progress.
- action "quiet": set the OpenBoss quiet threshold (in minutes) for the current session. Accepts an integer in [1, 1440] via `minutes`. The override is persisted by Center and applied to the next quiet-window poll.

Call one action at a time; when the task is done, call two in a row — first `progress` (100% / remaining 0), then `stop`. Arguments that do not belong to the chosen action are rejected with an error.

## 2. Inspecting the live state

A stall can come from the current task, a delegated sub-task, a tool call, or an interrupted upstream request. Before you conclude anything, inspect the live state: check whether your last tool call, the sub-task you delegated, or the upstream request you were waiting on has already answered. Reuse valid prior work; only redo work after confirming it cannot be recovered.

## 3. Monitoring reminders

Quiet reminders and progress reminders are side notes, not interruptions — keep at your main task. A reminder carries only the signal: how long there has been no real progress, or which reminder this is. When one arrives, act on it:
- Done → `progress` (100% / remaining 0), then `stop`.
- Still working → do NOT stop; keep going. On a progress reminder, send `progress` first so the next one does not fire.
- Stuck → inspect the live state first (see section 2); if you cannot continue, `stop` and say why.

Only the main session reports progress; subagents do not.
