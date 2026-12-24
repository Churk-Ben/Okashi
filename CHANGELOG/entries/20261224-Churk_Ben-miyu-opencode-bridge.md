# 打通 Miyu 到 OpenCode 的转达与回话

| 日期 | 贡献者 | 关联 PR |
| --- | --- | --- |
| 2026-12-24 | Churk_Ben | 待创建 |

## 变更

按 README 的工作流铺下第一段胶水：Miyu 把话转给 OpenCode 会话里的 Astra，再把 Astra 的回话收回来，记在任务上。

- `src/opencode.ts`：OpenCode 后台服务的 HTTP 客户端。服务地址和密码从 XDG 状态目录下的 `opencode/service.json` 读（`OKASHI_OC_SERVICE` 可指到别处）；只封装建会话、发消息、等空闲（`POST /api/experimental/session/:id/wait`）、读消息四个调用。
- `src/store.ts`：任务记录，一个任务一个 JSON 文件，放在 `~/.okashi/tasks/<id>.json`（`OKASHI_HOME` 可改）；任务里显式记着 `directory` 和绑定的 OpenCode `sessionID`，转达和回话按 `turns` 顺序留档。
- `src/bridge.ts`：转达（新任务建会话，旧任务续同一会话）、等回话（长轮询 wait + 读最新助手正文）、查看任务和列任务。
- `src/mcp.ts`：给 Miyu 用的 MCP 服务（stdio），提供 `okashi_delegate`、`okashi_wait`、`okashi_status`、`okashi_list` 四个工具。默认最多同步等 20 秒，没等到就返回「还在跑」，之后用 `okashi_wait` 继续等。
- `tests/bridge.test.js`：用假的 OpenCode 服务替代真实模型，走一遍 MCP 客户端 → 转达 → 收回话 → 查看/列表，以及「先返回还在跑、再 wait 取回话」的路径。

## 兼容性与迁移

- 需要 Node 20+（用内置 fetch）。
- OpenCode 侧依赖 v2 后台服务的 HTTP API，其中 `experimental.session.wait` 被 OpenCode 标为实验接口，升级 OpenCode 时留意。
- 需要在 Miyu 配置里登记这个 MCP 服务：本机已在 `~/.miyu/etc/config.toml` 加 `[mcp.okashi]`，`command = ["node", "E:\\okashi\\dist\\mcp.js"]`，`venues = ["local", "private"]`，`clicall = false`。注意 `dist/` 不入库，换机器或升级后要先 `pnpm build`。
- 任务文件是新增的本地数据，不影响 Miyu、OpenCode 和 Codex 原有的会话与配置。

## 验证

- `pnpm typecheck` 通过。
- `pnpm build && node --test tests/*.test.js`：3 个用例全部通过（假 OpenCode 服务）。
- 在本机 Miyu 上保存配置后，core 日志出现 `mcp started service=okashi`、`mcp tools registered service=okashi tools=4`。
- 真实链路验收：通过 Miyu 的 `okashi_delegate` 给 `E:\okashi` 下的新 OpenCode 会话发了一条测试任务，同步等到了 Astra 的回话并记入任务 `t_a2607794`（会话 `ses_d5a464e3cffeebXm06KZf62Lck`，状态 `replied`）。
