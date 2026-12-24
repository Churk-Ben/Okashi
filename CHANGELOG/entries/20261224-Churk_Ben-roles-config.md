# 把三个角色做成可配置：supervisor / host / worker

| 日期 | 贡献者 | 关联 PR |
| --- | --- | --- |
| 2026-12-24 | Churk_Ben | 待创建 |

## 变更

Miyu → Astra → Sol 这条工作流里的角色不再写死在胶水里，改由 `~/.okashi/config.toml`（`OKASHI_CONFIG` 可指到别处）配置；没有配置文件时全部默认值等于原来的行为。

- `src/config.ts`：用 `smol-toml` 解析、`zod` 校验。三个固定槽位 `supervisor_agent`（代理智能体，现绑 Miyu）、`host_agent`（督工智能体，现绑 OpenCode 的 Astra）、`worker_agent`（劳务派遣，现绑 Codex 的 Sol）；每个槽位有 `backend`、`label`、会话策略枚举、默认/最大等待秒数，以及后端专属子表 `host_agent.opencode`（`agent`、`model`）、`worker_agent.codex`（`model`、`sandbox_mode`、`approval_policy`、`skip_git_repo_check`）。字段写错、类型不对、键不认识直接报错，不偷偷回退到默认值；文件变了按 mtime 重新读，改完下一次工具调用就生效。
- `src/opencode.ts`：服务注册文件路径按 `OKASHI_OC_SERVICE` → `host_agent.service_file` → XDG 状态目录；配置了 `opencode.agent` / `opencode.model`（`provider/model` 或 `provider/model#variant`）时建 OpenCode 会话会带上。
- `src/bridge.ts`、`src/ask.ts`、`src/sol.ts`：各工具默认等待和上限改从对应角色的配置读。`miyu_ask` 的默认等待统一成配置里的 `supervisor_agent.ask_wait_seconds`（60 秒，之前文案写 30、实现是 60）。
- `src/sol.ts`：力工的沙箱、审批、模型、跳过 git 检查从 `worker_agent.codex` 读；新力工创建时把这几项快照进 Worker 记录（`settings`），续接沿用快照，避免改配置意外放宽或收紧已经在跑的力工；旧力工没有快照就按当前配置。`turn_timeout_seconds > 0` 时用 Codex SDK 的 `AbortSignal` 取消这一轮，0 表示不限时。
- `src/store.ts`：Worker 新增 `settings` 快照字段。
- `src/mcp.ts`、`src/sol-mcp.ts`：回话/提问文案里的名字改用配置的 `label`；工具名、参数和记录里的 role 枚举不变。
- `config.example.toml`：带注释的配置样例。

## 兼容性与迁移

- 没有 `~/.okashi/config.toml` 时行为与之前一致；旧的任务/力工/询问记录不需要迁移。
- Miyu 的 `[mcp.okashi]` 和 OpenCode 的 `mcp.servers.okashi` 只是启动入口，不用改。
- 配置里不放 token、API key 或 Miyu 供应商配置；密钥和运行期路径仍由各端自己解析。会话 ID 不进配置，仍在任务/力工记录里。
- 改完代码要 `pnpm build` 并重启 MCP 进程（Miyu core 会自动拉起 `mcp.js`；OpenCode 侧重连或开新会话即可）。

## 验证

- `pnpm typecheck`、`pnpm build`；`node --test tests/*.test.js` 7 个用例通过，新增 3 个配置用例（无文件用默认值、部分字段补默认、未知键和类型错误报错）。
- `config.example.toml` 能被 `loadConfig()` 正常解析。
- 重启 MCP 后 Miyu core 日志显示 `mcp tools registered service=okashi tools=5`；OpenCode 日志显示 `mcp connected server=okashi tools=6`。
- 尚未做：带自定义 `config.toml` 的真实链路验收（比如改 `worker_agent.codex.sandbox_mode` 或 `turn_timeout_seconds` 后真派一次活）。
