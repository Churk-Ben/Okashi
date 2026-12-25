# 用官方 ACP SDK 执行力工任务

- 日期：2026-12-25
- 贡献者：Churk_Ben、Astra、Sol（Codex）
- 关联 PR：[#31](https://github.com/Churk-Ben/Okashi/pull/31)

## 变更与兼容性

- 门户仅对接 Miyu，宿主使用 OpenCode 会话并单独管理派活记录。力工通过 `@agentclientprotocol/sdk` 2.16.1 的稳定 v1 接口运行外部 stdio agent。移除旧 Provider、力工专用 HTTP 方法和两个 Codex 依赖。
- 需要 Node.js 24+。在 Okashi 外预装受信任的 ACP 程序、配置其原生认证和沙箱。检查项目自动加载的 MCP，避免力工递归调用宿主。子进程只继承可执行文件搜索路径、临时和系统目录相关环境，不透传宿主凭证。客户端不开放文件和终端，权限请求选择单次拒绝或取消；这无法限制 agent 自带工具。
- 先结束并核对旧执行，再升级两端并重连。无配置或 v1 仍能查询、转达；旧 SDK/HTTP 力工记录（含 `done`）只读。任务与询问无需迁移。新派活参照 `config.example.toml` 显式配置 `version = 2`、`worker_agent.backend` 和已启用的 `worker_agent.agents.<档案>`，替换预装程序、参数和真实选项 ID。不要复制旧权限字段或填入凭证。
- `worker_dispatch` 新建时使用绝对项目目录，`harness` 可选已启用的档案，`model` 可覆盖模型。投递前保存会话 ID 与实际设置，档案摘要用于核对本地配置。续派保留原目录和设置，优先 `session/resume`，仅支持 `session/load` 时隔离回放；恢复失败不再建会话。
- 当前接受 `configOptions` 中的字符串 `select`（含分组）。即使不覆盖模型，也要能确认 `model` 当前值。续派只核对设置，不重新写入。仅有旧模型接口、返回不支持的选项类型或无法区分最终正文的 agent 可能无法使用。
- 只交付 `end_turn` 且有可靠边界的最后非空助手正文；缺少消息 ID 时仅接受单个正文块。无法分界、缺少正文、选项不支持或漂移均失败。执行超时或宿主关闭时取消自有执行，等待原请求终态；未确认时持久阻断续派。查询等待超时和取消提醒都不会停止执行。

## 验证

- Linux、Node.js 24.22.3，未运行真实模型或真实 ACP agent。隔离构建 `d4e50f3` 基线，`node --test tests/opencode-worker.test.js tests/worker.test.js` 旧链路 9/9 通过。新链路用可控 stdio 替身替换旧 HTTP 夹具，覆盖真实协议时序、检查点、权限、回放、正文及取消，宿主用可控执行端验证持久化、通知及跨实例争用。
- `pnpm install --frozen-lockfile --ignore-scripts`、`npm run build`、`npm pack`，在另一空目录 `npm install` 生成的包。实际启动两个 MCP，保留 13 个工具名；验证无配置和 v1 拒派、旧 HTTP 记录只读、跨进程恢复、关闭宿主取消及第三进程拒绝重投。
- 独立替身验证缺失程序、分组选项、单块无 ID 正文、拒绝终态、忽略取消及 SIGTERM 后的有界清理；自有子进程已退出。静态核对角色导入方向和 SDK 归属。
- 日常 `npm run build`、`node --test tests/config.test.js tests/acp-worker.test.js tests/worker.test.js`：12/12 通过，4.904 秒。完整 `npm run typecheck`、`npm run build`、`npm test`、`npm run format:check`：20/20 通过，无跳过，18.519 秒。
