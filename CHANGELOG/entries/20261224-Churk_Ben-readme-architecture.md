# 按当前实现重写 README 并对齐 AGENTS 角色约定

| 日期 | 贡献者 | 关联 PR |
| --- | --- | --- |
| 2026-12-24 | Churk_Ben | 待创建 |

## 变更

- `README.md` 从项目定义阶段更新为当前可运行状态：补充 `~/.okashi/config.toml` 的 `supervisor_agent` / `host_agent` / `worker_agent` 三个槽位及默认绑定（Miyu / Astra / Sol），记录 `~/.okashi` 数据目录与 `supervisorSession`、`supervisor` / `host` / `worker` 字段。
- `README.md` 写明两个 MCP 服务及现有工具：supervisor 侧 `dist/supervisor-mcp.js` 的 `okashi_delegate` / `okashi_wait` / `okashi_status` / `okashi_list` / `okashi_answer`，host 侧 `dist/host-mcp.js` 的 `worker_dispatch` / `worker_wait` / `worker_status` / `worker_list` / `supervisor_ask` / `supervisor_wait`；补充等待期间带回 host 提问、用 `okashi_answer` 回答的协作流程。
- `README.md` 补充目录结构、`pnpm install` / `pnpm build` / `pnpm typecheck` / `pnpm test` 命令和 `config.example.toml` 入口。
- `AGENTS.md` 的项目边界改为区分角色槽位与具体智能体/模型，使用 supervisor / host / worker 角色称谓并注明默认绑定。

## 兼容性与迁移

仅文档变更，不改变运行时行为、配置 schema、数据格式或既有记录。README 反映当前实现，不承诺尚未做的通用调度或固定会话能力。

## 验证

- 纯文档修改，未运行无关测试；执行 `git diff --check` 通过。
- 核对 README 中的相对链接与目录/入口文件路径均存在；对照 `src/supervisor-mcp.ts`、`src/host-mcp.ts`、`src/config.ts` 和 `config.example.toml` 核对工具名、配置槽位与命令。

## 后续修正：角色称谓

- 2026-12-24：按挼挼确认的语义改正中文称谓——supervisor 是门户（向人协调，绑 Miyu），host 是宿主（向代理协调，绑 Astra），两者绑定的槽位不变。同步改了 README.md 的角色说明、src/bridge.ts / src/supervisor-mcp.ts / src/host-mcp.ts 的提示文案、config.example.toml 的注释和 tests/config.test.js 里的示例 label。
