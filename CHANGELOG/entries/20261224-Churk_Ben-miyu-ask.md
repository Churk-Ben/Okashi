# Astra 中途问 Miyu 小决策的通道

| 日期 | 贡献者 | 关联 PR |
| --- | --- | --- |
| 2026-12-24 | Churk_Ben | 待创建 |

## 变更

让执行中的 Astra 能把小决策直接问 Miyu，Miyu 把不合适的再拿去问挼挼。

- 任务记录新增 `miyuSession`（派活的 Miyu 父会话，`okashi_delegate` 新参数 `miyu_session` 传入）和 `waitingSince`（有 Miyu 转达正在同步等这个任务时记下开始时间）。
- 新增询问记录：`~/.okashi/questions/<id>.json`（`q_` 开头），记着任务、父会话、问题、状态和答复。
- Miyu 侧（`src/bridge.ts`、`src/mcp.ts`）：`okashi_delegate` 和 `okashi_wait` 等待期间每轮检查有没有这个任务新留下的未答询问，有就先把它带回给 Miyu 并返回；新增 `okashi_answer(question, answer)` 把答复写回询问记录。等待时的空闲轮询从 30 秒缩到 1 秒，问题能尽快被带出来。
- Astra 侧（`src/ask.ts`、`src/sol-mcp.ts`）：okashi MCP 服务新增 `miyu_ask(question, wait_seconds)` 和 `miyu_wait(question, wait_seconds)`。`miyu_ask` 通过 MCP 的 `_meta["ai.opencode/sessionID"]` 找到当前 OpenCode 会话对应的 Okashi 任务；只有在 Miyu 正在等这个任务（`waitingSince` 有值）时才能问，否则提示把问题写进汇报。

## 设计取舍

没有走 `session.respond` 往父会话注入事实的路子：Miyu 同步等 `okashi_delegate` 时父会话正处在运行中的一轮，注入的事实会并进这一轮，而工具调用还卡着，反而互相等；空闲时注入又会把内部问答推进 QQ 聊天里，要额外约定静默。现在问题借正在等待的那次工具调用带回，答复走 `okashi_answer`，不碰父会话的轮次和聊天投递。

限制：只有 Miyu 正在 `okashi_delegate` / `okashi_wait` 等这个任务时 Astra 才能问；后台跑着、Miyu 没在等时 `miyu_ask` 会直接报错。这种情况以后再做唤醒父会话的路子。

## 兼容性与迁移

- `okashi_delegate` 新增可选参数 `miyu_session`；不传时老任务记录没有 `miyuSession`，Astra 没法 `miyu_ask`（报错会说明原因）。
- 老任务记录不需要迁移，缺的字段按未设置处理。
- Miyu 的 `[mcp.okashi]` 配置不用改；改完代码 `pnpm build` 后重启 MCP 进程即可（core 会自动重新拉起）。
- OpenCode 里已经打开的旧会话可能还拿着旧的 MCP 工具清单（4 个 `sol_*`）；新会话或重连后能看到 6 个。

## 验证

- `pnpm typecheck`、`pnpm build`；`node --test tests/*.test.js` 4 个用例通过，新增「Astra 中途提问：转达提前带回问题，回答后继续等到回话」。
- 真实链路：Miyu 调 `okashi_delegate`（带 `miyu_session`）→ Astra 用 `miyu_ask` 留问 `q_708cdeda` → 转达提前把问题带回 → 答复写进询问记录 → Astra 拿到答复并转述回话，任务 `t_a2607794` 状态 `replied`。这次测试里那个旧 OpenCode 会话的工具清单还没刷新，Astra 直接调新构建的 `dist/sol-mcp.js` 完成了 `miyu_ask`。
- 未做：父会话空闲时唤醒 Miyu 提问的路子、`okashi_answer` 在 Miyu 会话里的真实工具调用验收（这次是用脚本写记录代答的）。
