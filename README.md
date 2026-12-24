# Okashi（お菓子）

用少量胶水代码连接三个协作角色，让日常对话和开发现场能接着处理同一个任务。模型、权限和会话仍由各端自己管理，不另起常驻服务或通用调度框架。

## 角色

- **supervisor**（门户）：接用户意见，整理目标、限制和授权范围转给 host；代答 host 的小决策，必要时请用户确认。
- **host**（宿主）：掌握任务全局，拆活、派活、核对结果并向 supervisor 汇报。
- **worker**（劳务派遣）：按 host 指令调查、实现、验证或审查，并返回结果。

## 快速开始

包已发布到 npm（`@churk_ben/okashi`），直接拉起两个 stdio MCP 服务即可，不需要本地克隆：

```bash
npx -y @churk_ben/okashi supervisor-mcp   # 门户侧
npx -y @churk_ben/okashi host-mcp         # 宿主侧
```

门户侧在 MCP 客户端里登记：

```toml
[mcp.okashi]
command = ["npx", "-y", "@churk_ben/okashi", "supervisor-mcp"]
```

宿主侧在 OpenCode 的 `opencode.jsonc` 里登记：`"mcp": { "servers": { "okashi": { "type": "local", "command": ["npx", "-y", "@churk_ben/okashi", "host-mcp"] } } }`。

配置默认读 `~/.okashi/config.toml`（样例见 [config.example.toml](config.example.toml)），`OKASHI_CONFIG` 可换配置路径，`OKASHI_HOME` 可换数据目录；字段写错、类型不对或遇到未知键会直接报错。门户侧自动唤醒依赖 Miyu 本机会话投递（`MIYU_HOME` 可换目录）。

## 协作怎么走

1. 门户用 `okashi_delegate` 把话转给宿主：消息先落盘，再投到对应 OpenCode 会话，默认不等，门户可以继续陪用户聊；显式传 `wait_seconds` 才同步等待。新任务带 `directory`，续接带 `task`。
2. 宿主用 `worker_dispatch` 把活派给力工，用 `worker_wait` 取回结果；同一力工可继续派下一轮。力工保持同步等待。
3. 宿主用 `supervisor_report` 向门户汇报，Okashi 往门户会话投一条 trigger 把它唤醒；遇到小决策用 `supervisor_ask` 提问，默认也不阻塞，问答都会自动投 trigger，门户用 `okashi_answer` 回答。
4. `okashi_wait`、`supervisor_wait`、`okashi_status` 等拉取/等待工具保留作兜底；旧宿主会话可能需要新建会话或重连 MCP 刷新工具清单。

## 工具一览

| 服务 | 工具 |
| --- | --- |
| `supervisor-mcp` | `okashi_delegate`、`okashi_wait`、`okashi_answer`、`okashi_status`、`okashi_list` |
| `host-mcp` | `worker_dispatch`、`worker_wait`、`worker_status`、`worker_list`、`supervisor_report`、`supervisor_ask`、`supervisor_wait` |

## 命令行与开发

```bash
okashi supervisor-mcp / host-mcp   # 启动对应 MCP 服务
okashi check-release v0.2.0        # 校验发布标签、版本号和 CHANGELOG 发布说明
okashi hooks install               # 把本地 Git 的 core.hooksPath 指向 .githooks
pnpm build / typecheck / test / format / format:check   # 开发者入口
```

克隆后运行一次 `okashi hooks install` 启用提交前格式化。npm 分发包包含 `dist/`、配置样例和 README；源码分 `src/cli.ts` 入口、`src/commands/` 维护命令、`src/core/` 配置与协作核心（桥接、存储、OpenCode / Codex 适配），回归测试在 `tests/`。

开发和提交约定见 [AGENTS.md](AGENTS.md)，每项变更在 `CHANGELOG/entries/` 留中文记录；发版时改好 `package.json` 版本、整理 `CHANGELOG/releases/<version>.md`，推 `v<version>` 标签后由 CI 校验并发布 npm 与 GitHub Release。
