# 让力工在本轮结束或提醒到期时唤醒宿主

| 日期 | 贡献者 | 关联 PR |
| --- | --- | --- |
| 2026-12-24 | Churk_Ben、Astra、Sol | [#13](https://github.com/Churk-Ben/Okashi/pull/13) |

## 变更

- `worker_dispatch` 派活后立即返回力工 ID。按本轮 MCP 调用的 `ai.opencode/sessionID` 记录派活会话，续派时重新绑定。力工完成、失败或达到执行时限后保存结果并通知该会话。宿主仍需核对结果并向门户汇报。
- `worker_watch(worker, after_seconds)` 为本轮加一次进度提醒，默认 60 秒，可设 1 至 86400 秒。只有派活会话能在原宿主 MCP 进程中管理提醒。重复设置会重新计时，`cancel: true` 只撤销尚未触发的提醒。已结束时直接返回本轮结果或失败信息。
- 到点还在执行时，宿主收到已用时间和最近事件的类型、时间，可重新设置提醒。提醒不取消执行，也不替代结束通知。`worker_agent.turn_timeout_seconds` 仍控制执行时限，默认 0（不限时）。超时后请求中止、记为 `failed` 并提示先核实已执行的操作。迟到的回话不能覆盖后续轮次。
- 不同宿主同时续派同一轮时，只有一次能成功。续派时短暂独占 `.dispatch` 文件并核对记录，避免重复启动。进程意外退出可能遗留该文件或 `running` 状态，需先核实实际执行情况。提醒随本轮或进程结束而清除，重连不会恢复计时。
- 终态保存失败时仍尝试通知派活会话，附上结果并警示磁盘状态可能过期。通知投递失败时只在标准错误中标明力工 ID、轮次和失败类型，不重发。执行失败返回摘要，避免转发原始错误输出；回话在保存和通知前过滤部分常见凭证格式，进度只展示事件类型和时间。

## 兼容性与迁移

- 旧 `worker_dispatch` 调用中的 `wait_seconds` 会被忽略。旧配置 `worker_agent.dispatch_wait_seconds` 仍按原范围校验，但不再生效，可删除。无需新增配置。主动等结果用 `worker_wait(worker, wait_seconds)`，其默认时长和上限仍由 `worker_agent.wait_seconds`、`worker_agent.max_wait_seconds` 控制。
- 旧记录无需迁移。缺少派活会话时不会向其他会话投递，可用 `worker_status` 或 `worker_wait` 查结果；下一轮从 OpenCode 派活时再绑定。通知未送达时也可主动查询，先核实执行结果再决定是否续派。
- 升级后重连 MCP 刷新工具列表。已自定义宿主提示词的用户可参考 `config.example.toml`，把派活后主动等待改为按需设置提醒、收到回话后验收。README 已按用户用法更新。

## 验证

- Windows、Node.js 24.16.0、pnpm 12.15.0。在独立目录用 `pnpm install --frozen-lockfile --offline` 安装依赖，按 Git 索引检出待验内容。`pnpm typecheck`（1.42 秒）、`pnpm build`（1.48 秒）、`pnpm format:check`（0.89 秒）、`pnpm test`（6.52 秒，12/12）通过。逐文件核对被测内容与提交一致。
- 扩展原力工用例，以模拟事件流和时钟验证提醒覆盖、取消、会话隔离、并发续派及投递失败。另用可控的迟到事件和临时文件写入冲突，验证超时后旧轮不覆盖新轮、保存失败仍回传结果。
- `npm pack` 后在带独立 `package.json` 的空项目中用 `npm install --prefix . --offline` 安装本地包。启动两个 MCP 服务，加载门户 5 个、宿主 8 个工具；用模拟 OpenCode 和替身 CLI 经 Codex SDK 联调。旧等待配置和调用参数均设为 30 秒，派活 22 毫秒返回。力工执行时门户补充消息、进度快照、跨会话续派、结束通知、超时中止请求、缺会话主动拉取及保存失败警示均通过。未用真实模型验收。
- 默认配置与 `config.example.toml` 解析结果一致，README 链接和审定文本已核对，`git diff --check` 通过。
