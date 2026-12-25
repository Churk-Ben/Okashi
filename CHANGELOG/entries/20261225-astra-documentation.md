# 拆分接入、协作和配置迁移指南

- 日期：2026-12-25
- 贡献者：Churk_Ben、Astra、Sol（Codex）
- 关联 PR：[#39](https://github.com/Churk-Ben/Okashi/pull/39)

## 变更与兼容性

- [README](../../README.md) 保留草稿的三角色介绍、双端 MCP 接入和首个请求，区分 npm 0.4.0 与同包版本号的 `nightly` 源码。npm 包不含 `docs/`，入口使用可公开访问的仓库链接和源码内路径。
- 协作草稿原文保留在 `743fb3f:docs/temp_doc.md`。将其改名为[协作指南](../../docs/collaboration.md)，整理 13 个工具的参数、通知、回执、等待与收尾；将配置和旧记录处理拆入[配置与迁移](../../docs/configuration.md)。
- [开发约定](../../AGENTS.md) 补充角色边界、会话归属、安全与迁移、文档验收、发版后回传和 CI 分工。本次仅整理文档，不改变运行行为、配置、历史数据或发布版本。

## 验证

- Node.js 24.22.3，隔离目录中执行 `pnpm install --frozen-lockfile` 时，pnpm 12 的最低发布时长策略拦截了 `@agentclientprotocol/sdk@2.16.1`。保留该策略，使用已安装的依赖在隔离副本运行 `npm run build` 和 `node dist/cli.js check-release v0.4.0`，均通过。
- 解析 README 的 TOML、JSON 并分别启动 npm 0.4.0 和源码构建的 `supervisor-mcp`、`host-mcp`。CLI 帮助及四次 stdio 握手成功；发布包两端握手显示 `0.1.0`，源码两端显示 `0.4.0`。未调用真实模型。
- 用 MCP SDK 的 `listTools()` 对照源码两端共 13 个工具的必填、可选参数；协作指南的 11 个 JSON 示例均通过对应输入 schema 校验。在隔离任务中按示例两次调用 `okashi_wait`，传回首条汇报的 `after` 游标后取得第二条汇报。
- 调用源码的 `loadConfig()` 解析缺省配置、`v0.4.0` 的 v1 模板、当前 v2 模板和指南示例。缺少版本的 v2 档案、禁用默认档案、v2 中的旧派活等待项和 `options.model` 均按预期被拒绝。隔离 `host-mcp` 拒绝无配置、v1 和指定不存在档案的派活，未启动力工。
- 相对链接均指向现有文件，README 的 3 个 GitHub 链接均返回 HTTP 200。`npm run format:check`、`node_modules/.bin/prettier --ignore-path /dev/null --check`（指定本次 5 个 Markdown 文件）和 `git diff --check origin/nightly` 通过。
