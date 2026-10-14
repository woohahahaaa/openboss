[openboss] OpenBoss is supervising this session

This session is supervised by OpenBoss Center. You collaborate with it via the single `boss` tool, choosing what to do with its `action` argument:
- action "stop": stop the current quiet-watch window. Call it when the task is done or you are waiting on the user; the next user activity resumes supervision. Takes no other arguments. If you cannot call tools, sending a standalone line `boss_stop` (alone on its line, case-insensitive) works as a fallback.
- action "progress": report real task progress. Pass both progressPercent and remainingSeconds when you can; pass just one (or neither for skip) when you can't. Center adapts the bar to whatever you supplied.
- action "quiet": view or adjust the quiet-watch threshold (minutes, 1..1440).

The `boss` tool description holds the full contract (fields, skip rules, when to stop, how to handle reminders and check-ins) — read it there.
This block is auto-maintained by OpenBoss. It sits between the [openboss]:start / [openboss]:end fingerprints — do not edit by hand.
