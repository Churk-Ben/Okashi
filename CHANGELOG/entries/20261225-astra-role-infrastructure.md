# 拆分角色配置、记录策略和文件基础设施

- 日期：2026-12-25
- 贡献者：Churk_Ben、Astra、Sol（Codex）
- 关联 PR：[#29](https://github.com/Churk-Ben/Okashi/pull/29)

## 变更与兼容性

- `infra` 提供路径、配置读取缓存、通用校验、文件锁和原子替换。`host/store` 管理任务、询问和派活记录，保留各自的争用策略、轮次复核和收尾保护。
- 三个角色分别定义配置，入口装配严格的 v1 校验；执行适配仅接收力工配置。MCP 启动入口归入 `entrypoints`，CLI 子命令不变。移除旧的内部配置、存储和 Provider 契约路径，更新调用方及测试。
- 无配置或存量记录迁移，无依赖变化。原生 SDK 和 HTTP 执行路径仍在使用。本步不改变等待、投递和权限行为。

## 验证

- Linux、Node.js 24.22.3，移开已核对的旧 `dist` 后构建，使用已安装依赖、隔离目录及替身。未调用真实模型。
- 日常 `npm run build`、`node --test tests/config.test.js tests/bridge.test.js`：11/11 通过，13.038 秒。
- 完整 `npm run typecheck`、`npm run build`、`npm test`、`npm run format:check`：20/20 通过，无跳过，17.303 秒。`git diff --check` 及条目格式检查通过。
- 独立构建基线 `fd90b8c`，用 MCP SDK 分别连接两版的 `host-mcp`、`supervisor-mcp`，对比 `tools/list`。宿主 8 项和门户 5 项工具定义完全一致。
