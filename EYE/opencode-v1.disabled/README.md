# opencode-v1 — 占位包

OpenCode V1 时代的 EYE 插件占位。

- `agent` = `opencode-v1`（接管列表里按此显示，与 `opencode-v2` 区分）
- 扫描/安装/重启目标仍是 opencode 软件（`homeCandidates`、`restart.process` 与 v2 一致）
- `agentCompatible: [1.0.0,1.999.999]`：只放行 OpenCode 1.x 的机器；装了 2.x 的机器点它会被版本门槛拒绝
- `operations` 为空 = 占位，暂无实际安装内容。真实插件就绪后按 `EYE/opencode-v2` 的布局补齐 `src/`、`plugin/openboss-EYE.js`、重新生成 manifest 即可
