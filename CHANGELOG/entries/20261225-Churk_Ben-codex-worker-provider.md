# 将 Codex 单轮执行收进内部 Worker Provider

| 日期 | 贡献者 | 关联 Issue | 关联 PR |
| --- | --- | --- | --- |
| 2026-12-25 | Churk_Ben、Astra、Sol | [#18](https://github.com/Churk-Ben/Okashi/issues/18) | 待定 |

## 变更

- `src/core/codex-worker-provider.ts` 通过 `snapshot(config)` 提取配置快照，通过 `run(input, onEvent)` 将设置映射到 Codex SDK，创建或续接线程并从事件流中提取最后一条助手回复。
- 事件回调只传递事件类型和线程 ID。收到 `thread.started` 即回传 ID，后续失败或超时也能随终态保存。中止后的迟到事件不会覆盖续派结果。
- `src/core/worker.ts` 继续管理轮次、首次提示、执行时限和中止、回复脱敏、持久化、通知归属、提醒及查询，不再导入 Codex SDK。

## 兼容性与迁移

- 沿用现有 `threadID` 和 `settings` 格式；新力工保存配置快照，续派沿用快照，旧记录缺少快照时按当前配置执行且不补写快照。模型为空时仍不向 SDK 指定模型。
- 初始提示仍只在没有 `threadID` 时发送，派活记录只保存宿主原话。工具参数、结果、失败及超时提示、脱敏规则保持不变。仅支持 Codex，无新增配置或持久字段，无需迁移。

## 验证

- 扩展 `tests/worker.test.js` 已有用例（仍为 3 项）。在两轮间修改配置，区分沿用快照与旧记录回退；用多条助手消息核对最终回复与结果查询；在收到线程事件后触发超时，核对中止、线程 ID 落盘和续派。保留并发续派、通知归属、提醒、脱敏、迟到事件和终态保存失败的回归。
- Linux、Node.js 24.22.3、`@openai/codex-sdk` 0.179.0，使用独立临时配置和替身，未调用真实模型。宿主在同一开发环境实测 `npm run typecheck`（1.438 秒）、`npm run build`（1.447 秒）、`node --test tests/worker.test.js`（3/3，0.575 秒）、`npm run format:check`（0.839 秒）、`git diff --check`（0.004 秒）通过，墙钟耗时合计 4.303 秒。
- 力工沙箱禁止桥接替身监听本机端口，宿主在允许本机监听的环境构建后运行 `npm test`，12/12 通过，无跳过（6.178 秒），以上命令墙钟耗时合计 10.481 秒。
