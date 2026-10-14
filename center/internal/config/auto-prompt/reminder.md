[openboss]

No real progress for %quietSeconds seconds (reminder %reminderedCount/%reminderLimit).

Decide now, per the `boss` tool contract you already have:
- done, or waiting on the user → stop monitoring: `boss` action "stop" (fallback: a standalone line `boss_stop`).
- stuck or still work to do → do not stop: inspect the live state (messages, tool results, todos, errors, workspace changes) and keep going.
