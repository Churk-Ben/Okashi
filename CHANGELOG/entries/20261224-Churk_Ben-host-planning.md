# 要求宿主在派发实现任务前汇报方案

| 日期 | 贡献者 | 关联 PR |
| --- | --- | --- |
| 2026-12-24 | Churk_Ben、Astra、Sol | [#17](https://github.com/Churk-Ben/Okashi/pull/17) |

## 变更

- 默认宿主提示词和 `config.example.toml` 要求宿主先理解背景、目标、约束和授权范围。缺少事实时可先派少量力工调查，再结合结果拆解目标，说明涉及的模块和接口、修改思路、不做的事、验证方法、验收标准、风险和待确认项。
- 派发实现任务前用 `supervisor_report` 向门户简报方案，简单任务也要先说清打算。重大、模糊或超出授权的事项用 `supervisor_ask` 确认，得到确认后再实施相关步骤。每项实现任务对应方案步骤，宿主按方案核对改动和验证证据。
- 同步 `worker_dispatch`、`supervisor_report` 和 `supervisor_ask` 的说明，门户侧 `supervisor_session` 和 `okashi_answer` 的说明也不再把询问限定为小决策。用户直接指挥且未绑定门户任务时，在当前会话汇报和确认。工具参数、提醒机制和执行流程不变；规划顺序由提示词引导，工具不强制拦截派活。

## 兼容性与迁移

- 使用新版 Okashi 且未设置 `host_agent.initial_prompt` 时，新任务会把新版默认提示词放在 OpenCode 会话的首条消息中。续接旧任务只发送本轮消息，旧会话的初始提示词不会自动更新。需要使用新默认值时请新建任务。
- 自定义 `host_agent.initial_prompt` 仍覆盖默认值，空字符串仍关闭初始提示词。可参考 `config.example.toml` 合并规划要求，或移除该配置项以使用默认值。已有任务记录无需迁移。

## 验证

- Windows、Node.js 24.16.0、pnpm 12.15.0。独立目录按 Git 索引检出并以 `pnpm install --frozen-lockfile --offline` 安装依赖。`pnpm format` 无改写，`pnpm format:check`、`pnpm typecheck`、`pnpm build`、`pnpm test`（12/12，6.29 秒）和 `git diff --cached --check` 通过。逐文件核对了被测内容与索引。
- 用 `node --input-type=module` 和 `smol-toml` 核对示例与编译后的宿主默认提示词完全一致。启动隔离的两个 MCP 进程，核对 `tools/list`（门户 5 个、宿主 8 个）及工具说明。用 `okashi_delegate` 向 `tests/helpers/fake-opencode.js` 投递 3 个会话、5 条消息：新任务首条为完整默认提示词加原话，续接只发本轮消息，自定义和关闭均生效，任务轮次只记录原话。未使用真实模型评估提示词遵循情况。
