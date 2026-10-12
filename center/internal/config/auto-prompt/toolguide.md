Single OpenBoss monitoring tool. Choose what to do with the `action` argument:
- action "stop": tell OpenBoss Center that this session (and any child sessions it spawned) are finished or blocked on user input. Center removes the session from the activity sheet; the per-session threshold override is preserved so the next rebuild uses the same value. Takes no other arguments. If you cannot call tools, sending a standalone line `boss_stop` (alone on its line, case-insensitive) in the conversation works as a fallback.
- action "progress": report your own estimate of the current task's progress to OpenBoss Center. Call this proactively while a long-running task is in progress, roughly every few minutes or whenever the estimate changes materially. Optional numeric arguments: progressPercent (0..100, how complete the task is) and remainingSeconds (how much time is left); send whichever you know — if you only know one, send just that field. For quick or simple projects that need no progress tracking, pass the action with neither field.
- action "quiet": set the OpenBoss quiet threshold (in minutes) for the current session. Accepts an integer in [1, 1440] via `minutes`. The override is persisted by Center and applied to the next quiet-window poll.
Arguments that do not belong to the chosen action are rejected with an error.


