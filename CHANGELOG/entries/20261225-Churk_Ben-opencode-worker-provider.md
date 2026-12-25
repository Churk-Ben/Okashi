# 让宿主按任务选用 Codex 或 OpenCode 力工

| 日期       | 贡献者                | 关联 Issue                                           | 关联 PR                                            |
| ---------- | --------------------- | ---------------------------------------------------- | -------------------------------------------------- |
| 2026-12-25 | Churk_Ben、Astra、Sol | [#18](https://github.com/Churk-Ben/Okashi/issues/18) | [#20](https://github.com/Churk-Ben/Okashi/pull/20) |

## 派活与续派

- 新建力工时，`worker_dispatch` 可传 `harness`（`codex` 或 `opencode`）和 `model`。省略时使用 `worker_agent.backend` 和对应配置。Codex 使用原生模型名，OpenCode 使用 `provider/model` 或 `provider/model#variant`。`worker_status` 和 `worker_list` 显示 Harness、所选模型和原生会话。
- 续派只需原 `worker` ID 和 `prompt`。传入 `harness` 或 `model` 会被拒绝，需要更换时请新建。每轮重新绑定派活宿主，提醒、完成、失败及超时通知只发给本轮宿主；没有宿主会话时用 `worker_wait` 或 `worker_status` 查询。
- `src/providers/opencode.ts` 复用 OpenCode v2 后台服务，单独创建力工会话。按输入 ID 和会话标记核对本轮消息，只提取最终回复正文。会话丢失、选项不符或执行结果不明时请先核实原会话，Okashi 不会自动改派或重做。
- 未启用的 Harness、无效参数在投递前拒绝。异步失败提供可识别的安全摘要；无法判断具体原因时提示核实，不回传原始服务错误或命令输出。
- `worker_wait` 等待超时不会取消执行。达到 `turn_timeout_seconds` 时，OpenCode 适配器会核对本轮输入、原生会话状态及待投递消息，再尝试撤回排队输入或中止执行。清理结果不明时，本进程阻止继续使用该会话。OpenCode v2.6.7 的中止接口只接受会话 ID，核对与中止之间存在时间差，请勿同时手动操作力工会话。超时后仍应先核实已执行的操作。

## 配置与兼容

- 配置仍为 v1。旧配置默认只允许 Codex。保留 Codex 为默认时，设置 `[worker_agent.opencode]` 下的 `enabled = true` 即可按任务派给 OpenCode；将 `[worker_agent]` 的 `backend` 设为 `"opencode"` 会同时启用并默认使用 OpenCode。禁用须同时使用 `backend = "codex"` 和 `enabled = false`，禁用后不能续派 OpenCode 力工。
- `worker_agent.opencode.agent` 和 `model` 留空时使用 OpenCode 原生默认值，独立于宿主的选项。OpenCode 权限由其原生配置决定，Codex 的沙箱和审批设置只约束 Codex。启用前请核对 OpenCode 智能体、工具和工作目录权限。配置示例见 [config.example.toml](../../config.example.toml)。
- 新记录保存 `harness` 和设置快照。`threadID` 标识 Codex 线程，`workerSessionID` 标识 OpenCode 力工会话，`opencodeSession` 只标识本轮通知目标。旧记录没有 `harness` 时按 Codex 读取，缺少快照时仍使用当前 Codex 配置，无需改写历史数据。旧版宿主无法识别 OpenCode 力工，避免混用新旧宿主续派。
- 运行环境要求见 [Node.js 24 变更](20261225-Churk_Ben-node-24.md)。升级后请刷新宿主 MCP 工具列表，自定义宿主提示词可参考配置示例更新派活说明。
- README 提供[派活和续派示例](../../README.md#派活和验收)，说明[如何核实超时结果](../../README.md#汇报提问和等待)以及[如何启用、配置和迁移力工](../../README.md#配置与迁移)。

## 验证

- 核对 `node dist/cli.js supervisor-mcp --help`、`node dist/cli.js host-mcp --help`，在隔离目录读取两端 MCP 工具列表，通过配置解析器和工具参数定义核对 README 的 7 段示例。README 与两份条目的相对链接、锚点和显式 Markdown 格式检查（`prettier --ignore-path /dev/null --check`）通过。
- Linux、Node.js 24.22.3、pnpm 12.26.0。`npm run typecheck`（1.610 秒）、`npm run build`（1.664 秒）、`npm run format:check`（1.069 秒）及 `git diff --check` 通过。构建后 `node --test tests/config.test.js tests/worker.test.js tests/opencode-worker.test.js`（12/12，2.977 秒）、`npm test`（18/18，6.685 秒）通过，无跳过。
- 扩展原配置和力工用例，验证示例与默认配置一致、旧记录在默认后端变化时仍续接 Codex、模型覆盖保留权限、可恢复错误和失败脱敏。新增 6 项 OpenCode HTTP 替身用例，验证原有 SDK 线程替身无法模拟的消息分页、原生默认选项、输入归属、空闲与投递时序、失败终态和中止清理。默认 agent 生效时，原生会话可能省略该字段，仍核对助手消息中的实际 agent。
- 在独立目录运行 `pnpm install --offline --frozen-lockfile`、`npm run build`、`npm pack --offline`，空项目执行 `pnpm --config.engine-strict=true add --offline --prod <本地包>`，核对安装包 `dist` 与开发目录构建结果一致。
- 安装包经 stdio MCP、Codex SDK 替身和本机 OpenCode HTTP 替身联调（4.443 秒）。同一宿主并行派给两种 Harness，核对模型、variant、沙箱和原生 ID；换宿主续派，再注入两种模型不可用错误。4 条提醒和 6 条终态通知均到达本轮宿主，`worker_status`、`worker_wait` 与记录一致。另验证未启用、续派更换选项、宿主会话冲突、原生会话缺失、SDK 加载失败和服务不可用。
- 在隔离的 HOME、XDG 和 Okashi 目录内启动 OpenCode v2.6.7 私有服务，使用本机回环假模型验证安装包。原生默认、只指定模型、指定 agent 和 `provider/model#variant` 三种情况均能新建并续接原会话，确认 variant 对应的请求参数到达假模型。另以 3 秒执行时限验证中止接口返回 `interrupted: true`、原生终态为 `interrupted`，随后原会话续派成功。未调用真实模型验收。
- README 文档更新：核对 `node dist/cli.js --help` 及两个 MCP 子命令帮助，在独立临时配置下仅初始化 MCP 并读取工具列表（门户 5 个、宿主 8 个），3 组派活示例字段与公开 schema 相符。7 处相对链接及锚点、7 段 JSON/TOML 示例检查通过；对本次三份 Markdown 显式使用 `prettier --check --ignore-path /dev/null`，并检查 `git diff --check`。本次未运行代码回归或模型验收。
