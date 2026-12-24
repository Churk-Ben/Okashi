# 给 Astra 派活力工 Sol 的 MCP 工具

| 日期 | 贡献者 | 关联 PR |
| --- | --- | --- |
| 2026-12-24 | Churk_Ben | 待创建 |

## 变更

补上 README 工作流的另一半：OpenCode 里的 Astra 可以把活派给 Codex CLI 里的力工 Sol，并拿回 Sol 的回话。

- `src/sol.ts`：力工是绑定了 Codex thread 的记录，放在 `~/.okashi/workers/<id>.json`（`w_` 开头）。用 `@openai/codex-sdk` 起新 thread 或用 `resumeThread` 续同一个 thread；默认 `sandboxMode: "workspace-write"`、`approvalPolicy: "never"`、`skipGitRepoCheck: true`，在项目目录里能改文件、跑命令，但不等人审批。派活后立刻返回，回话写进记录，等的人轮询磁盘上的状态。
- `src/sol-mcp.ts`：给 OpenCode 用的 MCP 服务（stdio），工具 `sol_dispatch`、`sol_wait`、`sol_status`、`sol_list`，默认同步等 20 秒，没干完返回「还在干」，之后用 `sol_wait` 继续等。同一个力工同一时刻只跑一轮。
- `src/store.ts`：任务和力工共用一套 JSON 记录读写；新增 `Worker` 记录。
- 依赖新增 `@openai/codex-sdk@0.179.0` 和 `@openai/codex@0.179.0`（SDK 要的平台原生二进制，版本和本机 codex CLI 对齐）。

## 兼容性与迁移

- 需要在 OpenCode 全局配置里登记 MCP 服务：`opencode mcp add okashi --global -- node E:\okashi\dist\sol-mcp.js`，写进 `~/.config/opencode/opencode.jsonc` 的 `mcp.servers.okashi`，`opencode reload` 后生效。已有 OpenCode 会话会按 OpenCode 自己的规则刷新工具清单。
- `dist/` 不入库：换机器或更新代码后先 `pnpm build`。
- 力工记录是新增的本地数据（`~/.okashi/workers/`），不动 Miyu、OpenCode、Codex 自己的会话与配置。
- OpenCode 每个实例各起一个 `okashi-sol` 进程；换进程后用 `sol_wait` / `sol_status` 能读到磁盘上的结果，但正在跑的那一轮只活在最初的进程里。

## 验证

- `pnpm typecheck`、`pnpm build`，`node --test tests/*.test.js` 3 个用例通过。
- `opencode reload` 后 `opencode mcp list` 显示 `✓ okashi connected`。
- 真实链路：通过 Miyu 的 `okashi_delegate` 让 Astra 试派活，Astra 调 `sol_dispatch` 建了力工 `w_2c01e979`（thread `01a2a5bc-e524-72c2-80d9-9306344c299f`），Sol 回「能听到吗」，记录状态 `done`。
- 尚未验收：同一力工多轮续接（`resumeThread`）和失败路径。
