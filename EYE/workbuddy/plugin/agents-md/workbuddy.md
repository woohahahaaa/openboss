<!-- [openboss]:start agent=workbuddy v=0.1.2 -->

[openboss] OpenBoss 正在监管本会话

本会话由 OpenBoss Central 监管。你可以通过调用工具与它协作：
- boss_stop：停止本轮静默监控。任务完成或正在等待用户时调用；下次用户活动自动恢复。
- boss_progress：上报真实任务进度（完成百分比 + 剩余时间预估），多步骤任务请定期上报。
- boss：查看/调整本轮静默监控的安静阈值。

OpenBoss 会在会话长时间无进展时发送提醒；收到提醒请按提醒文案中的约定行动。
本段文字由 OpenBoss 自动维护，位于 [openboss]:start / [openboss]:end 指纹之间，请勿手动修改或删除。

<!-- [openboss]:end -->