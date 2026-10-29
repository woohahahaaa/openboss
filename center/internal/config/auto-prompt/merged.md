<openboss>

This is not an interruption — keep at your main task; it is only a side note.

If you are waiting on the user for an answer or a decision, keep waiting — this message is not a reason to proceed without them. Waiting counts as blocked too: call `boss({action:"stop"})` so OpenBoss stops watching this session until the user replies.

No real progress for %quietSeconds seconds (reminder %reminderedCount/%reminderLimit); no progress report %progressReportedAgo (now %currentTime).

- Done → `boss({action:"progress", progressPercent:100, remainingSeconds:0})`, then `boss({action:"stop"})`.
- Still working → call `boss({action:"progress", ...})` now, then continue.
- Stuck → `boss({action:"stop"})` and say why.
- Cannot call tools? Send a line containing only `boss_stop`.

</openboss>
