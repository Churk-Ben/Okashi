# 隔离门户投递、宿主任务和派活通知

- 日期：2026-12-25
- 贡献者：Churk_Ben、Astra、Sol（Codex）
- 关联 PR：[#30](https://github.com/Churk-Ben/Okashi/pull/30)

## 变更与兼容性

- 门户通过 `HostTasks` 转达、等待、查询和答复。宿主持有任务与询问，给门户的结果仅包含展示所需信息。`SupervisorDelivery` 负责按父会话投递汇报及询问，并保留平台会话的唤醒回退。
- 宿主负责原生会话、派活轮次、提醒与回传。MCP 入口按角色注入配置、通知与执行实现。每次装配独立管理运行中轮次，原生执行和通知会话仍分开绑定。
- 移除 `core` 下的混合编排。v1 执行适配仍使用原生 SDK 及 HTTP，旧 OpenCode Provider 仍需宿主的服务发现及会话模块。无依赖、公开参数、配置或存量记录迁移。

## 验证

- Linux、Node.js 24.22.3，空 `dist` 构建，使用已安装依赖、隔离目录与替身。未使用真实模型。
- 日常 `npm run build`、`node --test tests/bridge.test.js tests/worker.test.js`：11/11 通过，13.311 秒。验证转达、等待、首答、唤醒失败和派活通知；并发用例以独立装配替代重复加载模块。
- 完整 `npm run typecheck`、`npm run build`、`npm test`、`npm run format:check`：20/20 通过，无跳过，17.920 秒。差异和条目格式检查通过。
- 静态核对角色目录间仅引用对端 `api.ts`，`infra` 无角色依赖。与 `fd90b8c` 基线逐项比较两个 stdio 入口的 `tools/list`，13 项定义均未变。
