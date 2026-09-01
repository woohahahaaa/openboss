[openboss]

The current task has made no real progress for %min minutes.

First, immediately assess the current state and take the matching action:
- Task is complete: verify the result, then call the `boss` tool with action "stop" to stop monitoring; it will automatically resume after the user's next instruction.
- Just waiting for user choice, confirmation, or additional info: call the `boss` tool with action "stop" to stop monitoring; it will automatically resume after the user's next reply.
- Task is stuck or still needs work: do NOT stop — review the live state and keep making progress.

If you cannot call the boss tool, reply with exactly one standalone line: boss_stop (case-insensitive). Do not include any other text.

Inspect the current execution site first. The stall may be caused by the current task, a delegated sub-task, a tool call, or an interrupted upstream request. Diagnose the actual cause and keep moving.

Review existing messages, tool results, todos, error output, and workspace changes. Reuse valid prior work; only redo work after confirming it cannot be recovered.

This is reminder %cnt/%max. Sessions aborted in this round: %abort.