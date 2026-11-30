# OpenBoss

你不用守着 AI 编程窗口。OpenBoss 常驻本机，把所有 AI 会话的实时进度集中到一个页面；谁卡住了，它主动提醒你，还会去催那个会话汇报进度。

## 如何使用

1. **打开控制台**：<http://127.0.0.1:18799>（默认端口，实际端口写在 `~/.openboss/port`，Windows 在 `%USERPROFILE%\.openboss\port`）。macOS 桌面上的 `OpenBoss.app`、Windows 桌面上的 `OpenBoss.lnk` 双击即开。
2. **给客户端装 EYE 插件**：首次打开会引导一键安装，之后也能从侧边栏「添加 Agent」随时加。目前支持 OpenCode、Claude Code、ChatGPT、DeepSeek Harness、WorkBuddy。
3. **看进度**：主界面上每个会话是一张实时更新的卡片——在跑什么、走到哪一步、谁卡住了都在上面，卡住会提醒你。
4. **手机 / 另一台电脑看**：同一局域网直接开 `http://<本机IP>:18799`。控制台没有登录，局域网里谁都能操作，建议只在可信网络使用，或由反向代理加一层认证；只想限本机，就把 `~/.openboss/config.json` 的 `bindHost` 设为 `127.0.0.1`。
5. **升级**：侧边栏「系统设置」出现可更新提示时，进去点「升级」；等价命令 `openboss upgrade`。

## 如何安装

### macOS / Linux

打开「终端」（Terminal），把下面这行粘进去回车：

```sh
curl -fsSL https://raw.githubusercontent.com/woohahahaaa/openboss/main/install.sh | sh
```

### Windows

打开 PowerShell（不需要管理员身份），把下面这行粘进去回车：

```powershell
irm https://raw.githubusercontent.com/woohahahaaa/openboss/main/install.ps1 | iex
```

脚本会下载最新版本、装到 `~/.openboss/app`、加进 PATH、注册登录自启（macOS 用 LaunchAgent，Windows 用登录任务），并在桌面放好启动壳；重复执行即为升级。Windows 上若安全软件拦截自启注册，脚本会明确报错，把 `openboss.exe` 加入信任区后重跑即可。

不想用脚本，就去 [Releases](https://github.com/woohahahaaa/openboss/releases) 下载对应平台的压缩包，解压后保持 `openboss`（Windows 为 `openboss.exe`）与 `EYE/` 同目录，直接运行 `openboss serve`。

常用命令：`openboss service status | start | stop` 查看 / 启停自启服务，`openboss serve` 前台运行，`openboss upgrade` 升级；日志在 `~/.openboss/log/center.log`。从源码跑用 `./alive/alive.sh`（加 `dev` 参数起 Vite 热更新）。
