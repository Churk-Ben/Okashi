# 将 Codex 单轮执行收进内部 Worker Provider

| 日期 | 贡献者 | 关联 Issue | 关联 PR |
| --- | --- | --- | --- |
| 2026-12-25 | Churk_Ben、Astra、Sol | [#18](https://github.com/Churk-Ben/Okashi/issues/18) | [#19](https://github.com/Churk-Ben/Okashi/pull/19) |

## 变更

- `src/core/worker-provider.ts` 定义内部接口 `WorkerProvider` 及单轮输入 `WorkerRunInput`、回传事件 `WorkerEvent`。具体适配代码集中在 `src/providers/`，文件按 Harness 命名，便于按名称定位 SDK 相关逻辑。
- `src/providers/codex.ts` 实现 `WorkerProvider`：通过 `snapshot(config)` 提取配置快照，通过 `run(input, onEvent)` 将设置映射到 Codex SDK，创建或续接线程并从事件流中提取最后一条助手回复。
- 事件回调只传递事件类型和线程 ID。收到 `thread.started` 即回传 ID，后续失败或超时也能随终态保存。中止后的迟到事件不会覆盖续派结果。
- `src/core/worker.ts` 继续管理轮次、首次提示、执行时限和中止、回复脱敏、持久化、通知归属、提醒及查询，不再导入 Codex SDK。

## 兼容性与迁移

- 沿用现有 `threadID` 和 `settings` 格式；新力工保存配置快照，续派沿用快照，旧记录缺少快照时按当前配置执行且不补写快照。模型为空时仍不向 SDK 指定模型。
- 初始提示仍只在没有 `threadID` 时发送，派活记录只保存宿主原话。工具参数、结果、失败及超时提示、脱敏规则保持不变。仅支持 Codex，无新增配置或持久字段，无需迁移。

## 验证

### 目录调整后的回归与安装

- 对照 `a525bb8` 干净构建的 JavaScript，去掉注释后 Codex 适配代码一致，`worker.js` 只有导入路径变化。测试通过 `core/worker.js` 调用，未引用旧模块，无需随目录调整修改。
- 在独立目录用 `pnpm install --offline --frozen-lockfile` 安装依赖，`npm run typecheck`（1.640 秒）、`npm run build`（1.668 秒）、`npm test`（12/12，6.241 秒）通过。`npm run format:check` 和 `git diff --check` 通过。
- `npm pack --offline` 后在空项目运行 `pnpm add --offline --prod <本地包>`。包内包含 `dist/providers/codex.js`，无旧适配文件。用安装的 `okashi host-mcp` 加载 8 个工具并通过 stdio 调用 `worker_list` 成功。将原有力工测试指向安装包的 `dist` 和依赖，3/3 通过，未调用真实模型。

### 结构调整前的回归

- 扩展 `tests/worker.test.js` 已有用例（仍为 3 项）。在两轮间修改配置，区分沿用快照与旧记录回退；用多条助手消息核对最终回复与结果查询；在收到线程事件后触发超时，核对中止、线程 ID 落盘和续派。保留并发续派、通知归属、提醒、脱敏、迟到事件和终态保存失败的回归。
- Linux、Node.js 24.22.3、`@openai/codex-sdk` 0.179.0，使用独立临时配置和替身，未调用真实模型。宿主在同一开发环境实测 `npm run typecheck`（1.438 秒）、`npm run build`（1.447 秒）、`node --test tests/worker.test.js`（3/3，0.575 秒）、`npm run format:check`（0.839 秒）、`git diff --check`（0.004 秒）通过，墙钟耗时合计 4.303 秒。
- 力工沙箱禁止桥接替身监听本机端口，宿主在允许本机监听的环境构建后运行 `npm test`，12/12 通过，无跳过（6.178 秒），以上命令墙钟耗时合计 10.481 秒。

### 结构调整前的干净安装与 MCP 对照

- 分别用 `git archive` 导出 `nightly` 基线 `9d8154e` 和结构调整前的实现提交 `fefe23f`。在各自的隔离目录执行 `pnpm install --offline --frozen-lockfile`、`npm run build`、`npm run typecheck` 和配置、力工回归（各 6/6），再用 `npm pack --offline` 打包，在空项目用 `pnpm add --offline --prod <本地包>` 安装。两轮含构建、安装和联调各耗时 9.844 秒、9.852 秒；这些提交和安装包不包含本次目录与类型契约调整。
- 从安装包启动 `host-mcp`，通过 MCP stdio 客户端调用工具。Codex SDK 0.179.0 启动替身 CLI，通知经本机 HTTP 送到仓库的 OpenCode 替身。两版均在替身放行前返回力工 ID，等待超时不取消执行。切换宿主会话并修改配置后，续派仍沿用原线程和快照，不重复首次提示。新力工使用更新后的配置。
- 每版两次成功、一次执行失败、一次执行超时，均先保存终态再通知本轮宿主。1 秒执行时限触发 SDK 中止，替身进程收到 `SIGTERM`，无残留。重启 `host-mcp` 后可用原 ID 通过 `worker_status` 和 `worker_wait` 查询结果。统一临时目录、力工 ID 和时间戳后，两版的 18 条 MCP 响应、4 条通知及通知时的力工记录逐项一致。
