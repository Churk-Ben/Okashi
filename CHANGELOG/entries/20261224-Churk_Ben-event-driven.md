# 门户与宿主改为事件驱动转达

| 日期 | 贡献者 | 关联 PR |
| --- | --- | --- |
| 2026-12-24 | Churk_Ben | #6 |

## 变更

把门户（supervisor）与宿主（host）之间的转达改成事件驱动，消息先落盘，再直接往对方的现有会话投一条 trigger，不再靠同步等待占住当前会话；力工保持原来的同步等待。

- 新增 `src/core/miyu.ts`：按 Miyu 本机核心的行协议连 `MIYU_HOME`（默认 `~/.miyu`）下的 `run/socket` + `run/token`，握手后用 `session.send` 以 `from: "okashi"` 往门户会话投一条别的 agent 的消息；会话忙时由 Miyu 在下一步或下一轮听到，发完即关连接，不常驻。每次连接使用随机请求 id，避免撞上 Miyu 的跨连接重发识别。
- 新增 `src/core/relay.ts`：统一放门户 ↔ 宿主的 trigger 格式化、`triggerSupervisor` / `triggerHost` 和 `reportToSupervisor`。宿主汇报先写入任务 `turns`，再往门户会话投 trigger；门户正在 `okashi_delegate` / `okashi_wait` 同步等时由等待那边直接带回，不重复投。
- `src/core/bridge.ts`：`okashi_delegate` 默认不再等 host（`wait_seconds` 默认 0），写入任务和发送 OpenCode `POST /api/session/:id/prompt` 后立即返回；OpenCode 该接口本身在消息入队后即返回，默认 `delivery: "steer"`，宿主运行中补充会在下一次模型调用前看到。显式传正数 `wait_seconds` 或配置里保留正的 `reply_wait_seconds` 仍走原来的同步等待。`waitForReply` 等待时也会读取任务里新落盘的 host 汇报，避免同步等和汇报通道重复记录。
- `src/core/ask.ts`：`supervisor_ask` 不再要求门户正在等任务，问题落盘后直接往门户会话投 trigger；默认不阻塞（`wait_seconds` 默认 0），显式正数仍同步等。询问记录新增 `waitingUntil`，host 正在同步等时不重复投答复 trigger；`okashi_answer` 写回答复后，在 host 不同步等时往宿主 OpenCode 会话投答复 trigger；`answerQuestion` 返回是否触发及失败原因。
- `src/host-mcp.ts`：新增 `supervisor_report(message, task?)` 工具，宿主用它把进展或结果发回门户；`supervisor_ask` / `supervisor_wait` 工具说明同步改为事件驱动默认不等待，并能把 trigger 失败原因带回给宿主。
- `src/supervisor-mcp.ts`：`okashi_delegate` / `okashi_wait` / `okashi_answer` 的返回和说明改为不阻塞、自动唤醒；没有记下 `supervisor_session` 的任务会提示汇报时无法自动唤醒门户。
- `src/core/config.ts` 与 `config.example.toml`：`supervisor_agent.ask_wait_seconds` 和 `host_agent.reply_wait_seconds` 默认值改为 0；宿主默认初始提示词加入“用 `supervisor_report` 每轮汇报和交最终结果”，并同步配置样例。
- `tests/helpers/fake-miyu.js` 与 `tests/bridge.test.js`：增加假 Miyu 核心（命名管道 / Unix 套接字 + 令牌），覆盖默认转达不阻塞、`supervisor_report` 自动唤醒门户、默认 `supervisor_ask` 不阻塞以及 `okashi_answer` 自动唤醒宿主会话；`tests/config.test.js` 同步新默认值。

## 设计取舍

- 宿主 → 门户的普通完成汇报通过新增 `supervisor_report` 工具显式发出：不为此在 MCP 进程里常驻轮询 OpenCode 会话，也不另起调度服务；旧任务或旧宿主会话若仍只写最终回复，门户仍可用 `okashi_wait` 拉取 OpenCode 最新回复，保持兼容。
- 门户侧直接调用 Miyu 现有的本机行协议 `session.send` 而不是新开 CLI 进程或轮询：Miyu 对 `from` 消息按别的 harness 处理，空闲开一轮、忙时下一步听到、不打扰正在等的提问。
- 门户会话若在 QQ / Telegram 等平台私聊里，Miyu 会把本机头的 `session.send` 记成主人（带 `from` 也会被平台归属覆盖），门户的回复可能经平台桥发回聊天；trigger 文案已提示“内部转达、不是用户新消息，必要时用 skip_reply 保持安静”，但不改变 Miyu / 平台桥本身行为。

## 兼容性与迁移

- 工具本身保留：`okashi_delegate`、`okashi_wait`、`okashi_answer`、`supervisor_ask`、`supervisor_wait` 仍可用；显式传正数 `wait_seconds` 仍按原方式同步等，`okashi_wait` 仍可拉取 OpenCode 回话，旧任务记录和老询问记录无需迁移（缺的 `waitingUntil` 按未设置处理）。
- 默认配置现在不阻塞：没有配置 `reply_wait_seconds` / `ask_wait_seconds` 时，`okashi_delegate` 和 `supervisor_ask` 默认不等。**已有 `~/.okashi/config.toml` 如果仍显式写着 `reply_wait_seconds = 20` 或 `ask_wait_seconds = 60`，会继续按旧方式默认同步等；要启用事件驱动，请把这两项改为 0 或删除。**
- 宿主要把新汇报推给门户，需要使用新增的 `supervisor_report` 工具；旧 OpenCode 会话的 MCP 工具清单可能还没刷新，新建会话或重连 MCP 后可见。旧任务没记下 `supervisor_session` 时 `supervisor_report` 仍会落盘消息，但会提示无法自动唤醒门户。
- 门户自动唤醒依赖 Miyu 本机核心的 `run/socket` 与 `run/token`，默认数据根 `~/.miyu`，设置 `MIYU_HOME` 时跟随；找不到或核心没在跑时消息仍已落盘，工具会返回唤醒失败原因。
- 新增 `supervisor_report` 属于 host 侧工具清单增量，不改变已有工具入参；`okashi_answer` 的返回文案从“已把答复送给 host”变为“已记下.../已自动唤醒 host”，只影响展示文案。
- 力工（worker）链路和记录格式未改，仍是同步等待。
- README / AGENTS 未直接修改；建议之后在 README 补充：`supervisor_report` 工具与事件驱动协作流程、`ask_wait_seconds` / `reply_wait_seconds` 默认 0 及旧配置迁移、`okashi_delegate` / `supervisor_ask` 默认不阻塞与显式 `wait_seconds` 的兼容说明、`MIYU_HOME` 下的 Miyu 本机核心依赖，以及目录结构里的 `core/miyu.ts`、`core/relay.ts`。AGENTS 无需调整。

## 验证

- `pnpm typecheck`、`pnpm build`、`pnpm test`（10 个用例）通过；新增用例用假 Miyu 和假 OpenCode 覆盖事件驱动转达、汇报唤醒门户、提问与答复双向触发。
- `pnpm exec prettier --check` 对本次改动文件通过；校验 `config.example.toml` 中宿主和力工初始提示词与内置默认值一致（忽略 CRLF）。
- 对已安装的 Miyu 2026.12.5 核心做了只读握手验证：通过本机令牌 `hello` 成功（protocol 1），`session.list` 返回正常。OpenCode 会话忙时行为按本机源码核对：`POST /api/session/:id/prompt` 入队后立即返回，默认 `delivery: "steer"`，可在下一步看到补充。
- 真实链路验收（隔离 `OKASHI_HOME` / `OKASHI_CONFIG`、独立的本地 Miyu 会话和临时 OpenCode 会话；临时把 Miyu `mcp.okashi` 与 OpenCode `okashi` 指向本分支本地构建，测完按备份恢复并核对哈希一致，测试会话已删除）：
  - 门户 `okashi_delegate` 默认不等直接返回，Miyu 核心日志记录调用耗时 311ms / 58ms / 10ms，返回文案包含“不阻塞当前会话”；宿主 `supervisor_report` 后门户空闲会话收到 `from=okashi` 的 harness 消息并自动开启下一轮回复。
  - 宿主运行中收到门户补充：OpenCode 宿主会话在等待 shell 关卡时收到第二条 `okashi_delegate` 补充消息“蓝鲸-7”，下一轮 `supervisor_report` 原样带回该口令。
  - 门户运行中收到宿主汇报：门户正在 shell 关卡等待时 harness 汇报在 `turn.ended` 前到达，下一次模型调用看到并在同一轮回复中确认了汇报内容。
  - 旧工具兼容：显式 `wait_seconds: 15` 的 `okashi_delegate` 同步带回宿主回话（实际约 2.1s），`okashi_wait` 直接返回同一回话；`supervisor_ask` 默认不阻塞并唤醒门户，`okashi_answer` 自动唤醒宿主，宿主再用 `supervisor_report` 回报，整条问答链走通。
- 未做：Miyu 平台私聊（QQ / Telegram）会话里的静默投递未在真实聊天会话验证，仅保留 trigger 文案提示使用平台 `skip_reply`。

## 后续修正：Linux CI 测试替身（关联 PR #10）

- 2026-12-24：Windows 上 `tests/helpers/fake-miyu.js` 用命名管道并单独写 `run/socket` 注册文件，Linux 上却把 Unix 套接字直接监听在 `run/socket`，随后再往同一路径写注册文件失败；失败的用例又在 `try` 之前已经启动假 Miyu 服务，旧服务未关闭导致测试进程不退出。改为非 Windows 平台监听 `run/core.sock`，`run/socket` 只写连接路径，并在启动失败或关闭时回收服务与连接。
- 验证：本地 `pnpm format:check`、`pnpm typecheck`、`pnpm build`、`pnpm test`（10 个用例）通过。
