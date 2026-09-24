[openboss]

This is a progress-report check-in. It is NOT a task interruption: keep
working on your main task and simply report your progress as a side note.

You have not reported progress for %progressReportRemindMin minutes.

Last report: %progressPercent% at %progressReportedAt. It is now %currentTime.

After reporting, immediately resume your actual work in the very next turn
— never stop, summarize, or wait just because you sent a progress update.

Report your current status now with the `boss` tool (action "progress"):
- progressPercent: your honest estimate of task completion (0-100).
- remainingSeconds: your estimate of how much time is left.
- Report 100% / remaining 0 when the task is fully done.
- Keep estimates conservative; never inflate progress.
- Quick/simple projects: if no progress tracking is needed, simply call
  `boss` with action "progress" and no arguments — nothing is displayed and
  you will simply be asked again in %progressReportRemindMin minutes whether an
  update is needed
  (call it again with action "progress" and no arguments to keep it skipped).
- If you only know one of the two numbers, send just that field:
  progressPercent alone (no countdown), remainingSeconds alone (no bar),
  or any pair you can fill in. The bar adapts to whatever you supplied.

Only the main session reports progress — subagents do not report.

This is a periodic check-in; it repeats every %progressReportRemindMin minutes until you report.