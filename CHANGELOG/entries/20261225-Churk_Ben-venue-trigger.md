# 平台会话的宿主转达改用 Miyu 定时任务唤醒门户

| 日期       | 贡献者           | 关联 Issue | 关联 PR |
| ---------- | ---------------- | ---------- | ------- |
| 2026-12-25 | Churk_Ben、悠米 |            | [#25](https://github.com/Churk-Ben/Okashi/pull/25) |

## 行为

- Miyu 的 `session.send` 不接受平台会话（QQ、Telegram 等），会返回「平台会话不能直接发消息」（`venue_session`）。原先 `supervisor_report`、`supervisor_ask` 等转达落盘后调 `session.send` 投 trigger，遇到平台会话时会投递失败，门户收不到自动唤醒。
- `triggerSupervisor` 在 `session.send` 因平台会话被拒时，改为调 `miyu schedule add --session <门户会话> --at <下一分钟> <trigger 文本>`，到点由 Miyu 把消息交给会话运行一轮来唤醒门户。其他错误仍按原样报给调用方。
- 可用环境变量 `MIYU_BIN` 指定 miyu 可执行文件；未设置时 Windows 取 `%LOCALAPPDATA%\Programs\Miyu\current\miyu.exe`，其他情况用 PATH 里的 `miyu`。
- 定时任务方式最多延迟一分钟，Miyu 核心停止期间错过的不补。任务记录和 `supervisorSession` 不变。
- 作为命令行参数传给 miyu 的唤醒文本上限 2000 字符，超出时截断并提示用 Okashi 工具查看落盘的完整内容，避免大报告超出系统参数长度上限。

## 验证

- `pnpm build`、`pnpm typecheck`、`pnpm format:check`、`git diff --check` 通过。`node --test tests/bridge.test.js` 6/6 通过；`tests/config.test.js` 在当前 Windows 检出（CRLF）下因提示词换行差异失败，与本次改动无关。
- 在真实 Miyu 2026.12.5 + Okashi 本地 0.4.0 环境实测：`scheduleMiyuMessage` 以 `miyu schedule add --session <当前会话> --at <下一分钟>` 添加了一次性任务，到点会话被唤醒，确认可替代 `session.send`。
- 尚未在 Telegram 等其它平台会话上单独验收。
