# 给宿主和力工增加可配置的初始提示词

| 日期 | 贡献者 | 关联 PR |
| --- | --- | --- |
| 2026-12-24 | Churk_Ben | #5 |

## 变更

- `src/core/config.ts`：`host_agent` 和 `worker_agent` 新增 `initial_prompt` 字段，各带一份按角色表述的内置默认值（使用 supervisor/host/worker 和门户/宿主/力工，不写死具体智能体名称），说明协作方式、职责、汇报和提问边界。宿主默认提示词明确其主要职责是理解目标、拆解任务、派给力工、核对结果和向门户汇报，除必要的读代码、核对、方案判断和小修改外，实现与调查优先派给力工，避免一上来自己全干。配置里写字符串可覆盖，写 `""`（或只留空白）可关闭；未知键和类型校验沿用原有严格规则。
- `src/host-mcp.ts`：在 `worker_dispatch`、`worker_wait` 工具描述中强调宿主统筹、调查和实现优先派给力工、取回结果后自己核对再向门户汇报的分工。
- `src/core/config.ts`：新增 `composePrompt`，仅在初始提示词非空时把它拼在第一句话前面。
- `src/core/bridge.ts`：新任务创建 OpenCode 会话后，只在该会话的第一句话前附带初始提示词；续接已有任务不重复发送。任务记录的 `turns` 仍只写入 supervisor 原话，状态和最近转达/回话的呈现不变。
- `src/core/worker.ts`：新力工（没有 Codex thread ID）建立线程后的第一轮附带初始提示词；已有线程续接不重复发送。力工记录的 `turns` 仍只写入宿主原话。
- `config.example.toml`：同步补充两个 `initial_prompt` 默认值和“空字符串关闭、只在新建时发送一次”的注释。
- `tests/`：补充配置覆盖/清空、宿主新会话只发一次且不污染任务记录、力工新线程只发一次且不污染力工记录的回归断言；新增 `tests/worker.test.js` 使用假 Codex 线程验证力工路径。

## 兼容性与迁移

- 已有配置文件无需改动即可继续使用；未配置 `initial_prompt` 时，新建宿主会话和新力工会自动带上默认初始提示词。需要保持原来“不发送初始提示词”的行为，请在对应角色下设置 `initial_prompt = ""`。
- 已有任务记录和已有力工记录格式不变；task/worker 的 `turns` 不加入初始提示词，`okashi_status`、`okashi_list`、`worker_status`、`worker_list` 的呈现不受影响。
- 初始提示词只在新建会话/新线程的第一句话发送一次，续接不重复；后续修改配置只影响之后新建的会话或力工线程。
- README 和 AGENTS 本次未改动；README 建议补充：`host_agent` / `worker_agent` 主要字段加入 `initial_prompt`，配置章节说明默认值、`""` 关闭以及仅新建会话/力工首轮发送一次。AGENTS 无需调整。

## 验证

- `pnpm typecheck`、`pnpm build`、`pnpm test`（8 个用例）通过，测试断言覆盖宿主默认提示词中的拆解、优先派给力工和不自己全干的要求。
- 校验 `config.example.toml` 可被 `smol-toml` 解析，其中两个 `initial_prompt` 与内置默认值一致（忽略 Windows 检出的 CRLF 换行差异）。
- 对改动的代码文件运行 Prettier 格式化并通过检查；全仓库 `pnpm format:check` 涉及未改动文件的 CRLF 检出，不纳入本变更。
