# 让门户转达和宿主提问在投递后立即返回

| 日期 | 贡献者 | 关联 PR |
| --- | --- | --- |
| 2026-12-24 | Churk_Ben、Astra、Sol | [#12](https://github.com/Churk-Ben/Okashi/pull/12) |

## 变更

- `okashi_delegate` 和 `supervisor_ask` 投递后分别返回任务 ID 和询问 ID。投递成功只表示消息已送出，任务进度和答复由对方另行发回。
- 门户答复时保存结果并通知宿主。Windows 上 `supervisor_wait` 同时读询问记录时，若替换该文件遇到 `EPERM`，延迟 10 毫秒重试一次文件替换，不重复投递答复。
- 工具说明、宿主初始提示词和配置样例同步更新。README 聚焦角色、协作步骤和使用方法。
- 力工的 `worker_dispatch`、`worker_wait` 及其等待配置保持原样。

## 兼容性与迁移

- 两个投递工具从参数列表移除 `wait_seconds`。旧调用传入该参数时，服务端忽略它。调用方应删掉该参数；需要等待时，门户用 `okashi_wait(task, wait_seconds)`，宿主用 `supervisor_wait(question, wait_seconds)`。
- `host_agent.reply_wait_seconds` 和 `supervisor_agent.ask_wait_seconds` 仍可出现在旧配置中，正数也不再生效，可直接删除。各自的 `wait_seconds` 和 `max_wait_seconds` 仍控制对应等待工具的默认时长和上限。
- 既有任务和询问记录无需迁移。旧询问中的 `waitingUntil` 不再阻止答复通知，建议两端一起升级并重连 MCP 以刷新工具列表；自定义提示词中若有投递时等待的指示，请一并更新。

## 验证

- Windows、Node.js 24.16.0、pnpm 12.15.0：`pnpm typecheck`（1.75 秒）、`pnpm build`（1.81 秒）、`pnpm test`（6.41 秒，10/10）通过。使用模拟 Miyu、OpenCode 和力工，无真实模型调用。
- 合并重复的转达等待用例，改用两端 MCP 验证旧参数、旧配置、显式等待和中途提问。补充通知失败的链路，验证询问和答复仍可取回，并区分转达失败的任务状态。
- `npm pack` 后在空目录 `npm install` 本地包并启动两个 MCP 服务：门户 5 个、宿主 7 个工具。两个旧配置和旧调用参数均设为 30 秒，模拟宿主尚未回复时转达和提问分别在 36、12 毫秒返回。显式等待、答复和汇报通过，力工派活和等待仍提供原参数。
- README 链接和配置片段已核对，样例提示词与默认值一致。`git diff --check` 通过。Windows 工作区的 `package.json` 和 `tests/helpers/fake-miyu.js` 因 CRLF 被 Prettier 提示；核对两文件与 `nightly` 仅差行尾，在按仓库 LF 检出的干净副本中 `pnpm format:check` 通过。
