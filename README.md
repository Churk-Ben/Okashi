# Okashi（お菓子）

Okashi 用少量胶水代码连接三个协作角色，让日常对话和开发现场能接着处理同一个任务：

- **supervisor**（督工）：接收用户意见，整理目标、限制和授权范围后转给 host；代答 host 的小决策，必要时请用户确认。
- **host**（宿主）：掌握任务全局，拆活、派活、核对结果并向 supervisor 汇报。
- **worker**（劳务派遣）：按 host 指令调查、实现、验证或审查，并返回结果。

Okashi 只补连接：模型、权限和会话仍由各端自己管理，不另起常驻服务或通用调度框架。

## 现在提供什么

- 角色配置：`~/.okashi/config.toml` 管理三个角色槽位和后端选项，默认值见 [config.example.toml](config.example.toml)。
- 两个 stdio MCP 服务：supervisor 侧负责任务转达与询问答复，host 侧负责力工派遣与反向提问。
- 本地记录：任务、力工、询问分别存成 JSON，支持续接会话和多轮派活。
- CLI：通过 `okashi` 命令启动 MCP 服务或运行发布检查。

## 用 npx 启动 MCP 服务

包已发布到 npm（`@churk_ben/okashi`），客户端可以直接拉起，不需要本地克隆和构建：

```bash
npx -y @churk_ben/okashi supervisor-mcp   # supervisor 侧 MCP 服务
npx -y @churk_ben/okashi host-mcp         # host 侧 MCP 服务
```

supervisor 侧的 MCP 配置里登记（以支持 `command` 数组的 TOML 配置为例）：

```toml
[mcp.okashi]
command = ["npx", "-y", "@churk_ben/okashi", "supervisor-mcp"]
```

host 侧在 OpenCode 的 `opencode.jsonc` 里登记：

```jsonc
"mcp": {
  "servers": {
    "okashi": { "type": "local", "command": ["npx", "-y", "@churk_ben/okashi", "host-mcp"] }
  }
}
```

配置和记录放在 `~/.okashi`（可用 `OKASHI_HOME` 改），不随包走。本地构建后也可以直接运行 `dist/supervisor-mcp.js` / `dist/host-mcp.js`，或使用 `node dist/cli.js <子命令>`。

## 配置

配置默认从 `~/.okashi/config.toml` 读取，也可以用 `OKASHI_CONFIG` 指向别的文件；没有配置文件时使用内置默认值。字段写错、类型不对、遇到未知键或版本号不支持都会直接报错，不会静默回退。

三个槽位的默认标签分别是「督工」「宿主」「力工」，都可以在配置里改成自己的称呼：

| 槽位 | 角色 | 主要字段 |
| --- | --- | --- |
| `supervisor_agent` | 督工 | `backend`、`label`、`session`、`ask_wait_seconds`、`wait_seconds`、`max_wait_seconds` |
| `host_agent` | 宿主 | 通用字段加 `service_file`、`reply_wait_seconds`、`[host_agent.opencode]` 的 `agent` / `model` |
| `worker_agent` | 劳务派遣 | 通用字段加 `dispatch_wait_seconds`、`turn_timeout_seconds`、`[worker_agent.codex]` 的模型、沙箱和审批设置 |

`host_agent.opencode` 可选设置 OpenCode 的 agent 和模型；`worker_agent.codex` 配置模型、沙箱、审批策略和是否跳过 git 仓库检查。`worker_agent.turn_timeout_seconds > 0` 时会给单轮执行加超时取消。新力工创建时会把模型、沙箱和审批设置快照进记录，后续续接收该快照约束。

`OKASHI_HOME` 控制数据目录，默认 `~/.okashi`。任务、力工、询问记录分别在 `tasks/`、`workers/`、`questions/` 下；轮次角色是 `supervisor` / `host` / `worker`。

## 两个 MCP 服务

两个服务都是 stdio MCP，等待类工具默认先短等，没完成就返回 ID，再用对应的 wait 工具继续等；默认时长看配置。

### supervisor 侧（`supervisor-mcp`）

| 工具 | 作用 |
| --- | --- |
| `okashi_delegate` | 把现象、目标、限制和授权范围转给 host。新任务需要 `directory`，续接已有任务带 `task`；可用 `supervisor_session` 记下父会话，host 提问时回到这里。 |
| `okashi_wait` | 继续等某个任务里 host 的回话；中途 host 提问会提前把问题带回来。 |
| `okashi_status` | 查看任务状态、绑定的 host 会话和最近一次转达/回话。 |
| `okashi_list` | 列出最近的任务。 |
| `okashi_answer` | 回答 host 通过 `supervisor_ask` 提出的小决策，把答复送回正在等待的 host。 |

### host 侧（`host-mcp`）

| 工具 | 作用 |
| --- | --- |
| `worker_dispatch` | 把一块活派给 worker；新力工给 `directory`，接着同一个力工干就带 `worker`。 |
| `worker_wait` | 等某个力工这一轮的回话。 |
| `worker_status` | 查看力工状态、目录、Codex thread 和最近一次派活/回话。 |
| `worker_list` | 列出最近用过的力工。 |
| `supervisor_ask` | 向 supervisor 问一个小决策；只在 supervisor 正在等这个任务时可用。 |
| `supervisor_wait` | 等某个询问的答复。 |

## 一次协作怎么走

1. 用户把想法告诉 supervisor，supervisor 用 `okashi_delegate` 转给 host，带上目标、限制、授权范围、项目目录和当前 `supervisor_session`。Okashi 新建或续接对应的 OpenCode 会话。
2. host 把活拆开，用 `worker_dispatch` 派给一个或多个力工；同一个力工可继续派下一轮，结果通过同步等待或 `worker_wait` 取回。
3. host 遇到执行中的小决策，用 `supervisor_ask` 提问。supervisor 正在等这个任务时，`okashi_delegate` / `okashi_wait` 会先带回问题；supervisor 用 `okashi_answer` 回答后，host 继续执行。需要用户拍板时，supervisor 明确回复待确认事项，host 先暂停相关活并汇报。
4. host 完成或阶段汇报后，supervisor 用 `okashi_wait` / `okashi_status` 取回结果并转达用户；同一任务后续追问继续走原来的 OpenCode 会话。

## 命令行入口

包的 `bin` 是 `okashi`，指向构建后的 `dist/cli.js`。可用子命令：

```bash
okashi supervisor-mcp          # 启动 supervisor 侧 MCP 服务（stdio）
okashi host-mcp                # 启动 host 侧 MCP 服务（stdio）
okashi check-release v0.1.1    # 校验发布标签、版本和 CHANGELOG 发布说明
okashi hooks install           # 把本地 Git 的 core.hooksPath 指向 .githooks
okashi help [command]          # 查看帮助
```

`check-release` 不填标签时读取 `GITHUB_REF_NAME`，供本地和发布工作流共用。`hooks install` 用于给当前仓库启用提交前格式化钩子。

## 目录结构

```text
src/
  cli.ts                  CLI 入口（commander 子命令）
  supervisor-mcp.ts       supervisor 侧 MCP 服务
  host-mcp.ts             host 侧 MCP 服务
  commands/
    check-release.ts      发布标签与 CHANGELOG 校验
  core/
    ask.ts                host → supervisor 提问与答复
    bridge.ts             supervisor ↔ host 转达、收回话和带回提问
    config.ts             角色配置加载与校验
    opencode.ts           OpenCode 后台 HTTP 客户端
    store.ts              任务 / 力工 / 询问 JSON 记录
    worker.ts             host → worker（Codex SDK）派活与等待
tests/
  bridge.test.js          supervisor 侧 MCP 链路（假 OpenCode 服务）
  config.test.js          配置默认值、补全和报错
  helpers/                测试替身
config.example.toml       带注释的配置样例
CHANGELOG/                变更与验收记录
```

## 开发与验证

```bash
pnpm install
pnpm build                                  # 编译 src/ 到 dist/；dist/ 不入库
pnpm typecheck
pnpm test                                   # node --test tests/*.test.js，使用假 OpenCode 服务
pnpm format                                 # 用 Prettier 格式化主要代码
pnpm format:check                           # 检查主要代码格式
node dist/cli.js check-release v<版本>       # 发版前校验标签、版本和发布说明
```

克隆后构建并运行一次 `node dist/cli.js hooks install`（或在仓库内运行 `okashi hooks install`），即可把本地 Git 的 `core.hooksPath` 指向 `.githooks`；提交前钩子只对本次暂存的文件运行 Prettier 并把结果重新加入暂存区。它不依赖额外常驻服务，也不会在 `pnpm install` 时自动执行。

普通回归不需要真实模型；改完代码后记得重新构建，并重启或重连各 MCP 客户端登记的进程，让新入口或新工具清单生效。开发和提交约定见 [AGENTS.md](AGENTS.md)，每项变更在 `CHANGELOG/entries/` 留中文记录。
