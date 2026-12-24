# 把工具名和记录字段改成角色名，去掉智能体名字残留

| 日期 | 贡献者 | 关联 PR |
| --- | --- | --- |
| 2026-12-24 | Churk_Ben | 待创建 |

## 变更

角色可配置之后，工具名、参数、记录字段里还写死着 miyu / astra / sol 的名字，这次统一换成 supervisor / host / worker（具体名字只留在配置的 `label` 里）。

- host 侧（OpenCode 用的）MCP 服务：工具 `sol_dispatch` / `sol_wait` / `sol_status` / `sol_list` / `miyu_ask` / `miyu_wait` 改为 `worker_dispatch` / `worker_wait` / `worker_status` / `worker_list` / `supervisor_ask` / `supervisor_wait`；MCP 服务名 `okashi-sol` → `okashi-host`。
- supervisor 侧（Miyu 用的）工具名 `okashi_*` 不变（本来是项目名，不带智能体名）；参数 `miyu_session` → `supervisor_session`。
- 记录字段：Task / Question 的 `miyuSession` → `supervisorSession`；Turn 的 `role` 枚举 `miyu` / `astra` / `sol` → `supervisor` / `host` / `worker`。
- 源文件按角色改名：`src/mcp.ts` → `src/supervisor-mcp.ts`、`src/sol-mcp.ts` → `src/host-mcp.ts`、`src/sol.ts` → `src/worker.ts`，构建产物对应 `dist/supervisor-mcp.js` / `dist/host-mcp.js`。函数 `askMiyu` → `askSupervisor`。
- 入口配置跟着改：Miyu 的 `[mcp.okashi] command` 指向 `dist/supervisor-mcp.js`，OpenCode 的 `mcp.servers.okashi.command` 指向 `dist/host-mcp.js`。
- 默认 `label` 仍是 Miyu / Astra / Sol，回话和提问文案里的名字继续取配置的 `label`。

## 兼容性与迁移

- 本机 `~/.okashi` 里已有的任务、力工、询问记录（各 1 条）已做一次性字段/角色重写：`miyuSession` → `supervisorSession`，`role` 改成新枚举。未保留旧字段的兼容读取。
- OpenCode 里之前打开的旧会话可能还缓存着旧工具名（`sol_*` / `miyu_ask`），新会话或重连后是新的；Miyu 侧配置改了路径，core 会按新命令拉起 MCP 进程。
- 之前几条 changelog 记录里写的旧工具名是当时的实际情况，不再改。

## 验证

- `pnpm typecheck`、`pnpm build`；`node --test tests/*.test.js` 7 个用例通过（测试里的 MCP 入口改成 `dist/supervisor-mcp.js`，`miyu_session` 改 `supervisor_session`）。
- 尚未做：改完名字后的真实链路验收（Miyu 重新拉起新 MCP 进程、OpenCode 新会话看到新的 6 个工具名）。

## 验收补充

- 清理改名残留：`src/worker.ts` 的 `waitForSol` → `waitForWorker`；`src/store.ts`、`src/ask.ts`、`src/bridge.ts` 注释里的旧工具名 `miyu_ask` 和旧角色名改回角色称谓。
- 核对文档与配置样例：`config.example.toml` 的等待项已指向 `supervisor_ask` / `supervisor_wait` / `worker_dispatch` / `worker_wait`；仓库当前代码与样例中无旧工具名、旧参数、旧字段残留（历史 changelog 按原记录保留）。本机 `~/.miyu/etc/config.toml` 与 OpenCode 配置入口分别指向 `dist/supervisor-mcp.js`、`dist/host-mcp.js`（仅核对，未改动）。
- 旧记录：核对本机 `~/.okashi` 现有任务、力工、询问记录，均已是 `supervisorSession` 与 `supervisor` / `host` / `worker` 角色；仍未保留旧字段兼容读取。
- MCP 工具面：`dist/supervisor-mcp.js` 暴露 `okashi_answer` / `okashi_delegate` / `okashi_list` / `okashi_status` / `okashi_wait`；`dist/host-mcp.js` 暴露 `supervisor_ask` / `supervisor_wait` / `worker_dispatch` / `worker_list` / `worker_status` / `worker_wait`。
- 真实力工链路：用隔离的临时 `OKASHI_HOME` 通过 `dist/host-mcp.js` 调 `worker_dispatch`，力工 `w_94c91391` 返回「链路正常」，状态 `done`。
