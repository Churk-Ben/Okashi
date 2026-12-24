# Okashi（お菓子）

Okashi 用少量胶水代码连接个人助手 Miyu、OpenCode 和 Codex CLI，让日常对话和开发现场能接着处理同一个任务。

三个角色按流程固定为 **supervisor**（督工，负责向人协调）、**host**（宿主，负责向代理协调）和 **worker**（劳务派遣）。默认分别绑定 Miyu、OpenCode 里的 Astra 和 Codex CLI 里的 Sol；标签、等待时间和权限都可以在配置里改。

## 现在是什么状态

已经过了项目定义阶段，是一套可日常使用的个人实现：

- 角色配置：`~/.okashi/config.toml` 管理三个角色槽位和后端选项，缺省值等价于 [config.example.toml](config.example.toml)。
- 两个 MCP 服务：supervisor 侧管任务转达与询问答复，host 侧管力工派遣与反向提问。
- 本地记录：任务、力工、询问分别存成 JSON，支持续接会话和多轮派活。
- 验证：`pnpm typecheck`、`pnpm build`、`pnpm test` 通过；supervisor ↔ host 的转达/等待/中途提问、host ↔ worker 的真实 Codex 派活链路都已跑通。

Okashi 只补连接：模型、权限和会话仍由 Miyu、OpenCode、Codex CLI 各自管理，不另起常驻服务或通用调度框架。

## 用 npx 跑 MCP 服务

包已经发到 npm（名字 `okashi`），MCP 客户端可以直接用 npx 拉起，不用本地克隆和构建：

```bash
npx -y @churk_ben/okashi supervisor-mcp   # 给 supervisor（现在是 Miyu）用的 MCP 服务
npx -y @churk_ben/okashi host-mcp         # 给 host（现在是 OpenCode）用的 MCP 服务
```

在 Miyu 的 `~/.miyu/etc/config.toml` 里：

```toml
[mcp.okashi]
command = ["npx", "-y", "@churk_ben/okashi", "supervisor-mcp"]
venues = ["local", "private"]
clicall = false
```

在 OpenCode 的 `opencode.jsonc` 里：

```jsonc
"mcp": { "servers": { "okashi": { "type": "local", "command": ["npx", "-y", "@churk_ben/okashi", "host-mcp"] } } }
```

配置和记录仍然放在 `~/.okashi`（`OKASHI_HOME` 可改），不随包走。

## 角色与配置

配置默认从 `~/.okashi/config.toml` 读取，也可以用 `OKASHI_CONFIG` 指向别的文件；没有配置文件时使用内置默认值。字段写错、类型不对、遇到未知键或版本号不支持都会直接报错，不会静默回退。

| 槽位 | 默认绑定 | 职责 |
| --- | --- | --- |
| `supervisor_agent` | Miyu | 接收用户意见，整理目标、限制和授权范围后转给 host；代答 host 的小决策，必要时请用户确认。 |
| `host_agent` | OpenCode 里的 Astra | 掌握任务全局，拆活、派活、核对结果并向 supervisor 汇报。 |
| `worker_agent` | Codex CLI 里的 Sol | 按 host 指令调查、实现、验证或审查，并返回结果。 |

三个槽位都支持 `backend`、`label`、`session`、等待时长和 `max_wait_seconds`；`[host_agent.opencode]` 可选设置 OpenCode 的 `agent` / `model`，`[worker_agent.codex]` 配置模型、沙箱、审批策略和是否跳过 git 仓库检查。`worker_agent.turn_timeout_seconds > 0` 时会给单轮执行加超时取消。新力工创建时会把 `model`、沙箱和审批设置快照进记录，后续续接收该快照约束。

`OKASHI_HOME` 控制数据目录，默认 `~/.okashi`。任务、力工、询问记录分别在 `tasks/`、`workers/`、`questions/` 下；字段使用 `supervisorSession`，轮次角色是 `supervisor` / `host` / `worker`。

## 两个 MCP 服务

两个服务都是 stdio MCP，入口在构建后的 `dist/`，各自在 Miyu 和 OpenCode 的配置里登记。等待类工具默认先短等，没完成就返回 ID，再用对应的 wait 工具继续等；具体默认时长看配置。

### supervisor 侧：`dist/supervisor-mcp.js`

给 Miyu 用的 MCP 服务（服务名 `okashi`）：

| 工具 | 作用 |
| --- | --- |
| `okashi_delegate` | 把现象、目标、限制和授权范围转给 host。新任务需要 `directory`，续接已有任务带 `task`；可用 `supervisor_session` 记下父会话，host 提问时回到这里。 |
| `okashi_wait` | 继续等某个任务里 host 的回话；中途 host 提问会提前把问题带回来。 |
| `okashi_status` | 查看任务状态、绑定的 OpenCode 会话和最近一次转达/回话。 |
| `okashi_list` | 列出最近的任务。 |
| `okashi_answer` | 回答 host 通过 `supervisor_ask` 提出的小决策，把答复送回正在等待的 host。 |

### host 侧：`dist/host-mcp.js`

给 OpenCode 用的 MCP 服务（服务名 `okashi-host`）：

| 工具 | 作用 |
| --- | --- |
| `worker_dispatch` | 把一块活派给 worker；新力工给 `directory`，接着同一个力工干就带 `worker`。 |
| `worker_wait` | 等某个力工这一轮的回话。 |
| `worker_status` | 查看力工状态、目录、Codex thread 和最近一次派活/回话。 |
| `worker_list` | 列出最近用过的力工。 |
| `supervisor_ask` | 向 supervisor 问一个小决策；只在 supervisor 正在等这个任务（`okashi_delegate` / `okashi_wait`）时可用。 |
| `supervisor_wait` | 等某个询问的答复。 |

## 一次协作怎么走

1. 用户把想法告诉 Miyu，Miyu 用 `okashi_delegate` 转给 host，带上目标、限制、授权范围、项目目录和当前 `supervisor_session`。Okashi 新建或续接对应的 OpenCode 会话。
2. host 把活拆开，用 `worker_dispatch` 派给一个或多个力工；同一个力工可继续派下一轮，结果通过同步等待或 `worker_wait` 取回。
3. host 遇到执行中的小决策，用 `supervisor_ask` 提问。Miyu 正在等这个任务时，`okashi_delegate` / `okashi_wait` 会先带回问题；Miyu 用 `okashi_answer` 回答后，host 继续执行。需要用户拍板时，supervisor 回复「待挼挼确认」和要确认的事项，host 先暂停相关活并汇报。
4. host 完成或阶段汇报后，Miyu 用 `okashi_wait` / `okashi_status` 取回结果并转达用户；同一任务后续追问继续走原来的 OpenCode 会话。

## 目录结构

```text
src/
  config.ts            角色配置加载与校验
  store.ts             任务 / 力工 / 询问 JSON 记录
  opencode.ts          OpenCode 后台 HTTP 客户端
  bridge.ts            supervisor ↔ host 转达、收回话和带回提问
  ask.ts               host → supervisor 提问与答复
  worker.ts            host → worker（Codex SDK）派活与等待
  supervisor-mcp.ts    给 supervisor（Miyu）用的 MCP 服务
  host-mcp.ts          给 host（OpenCode）用的 MCP 服务
tests/
  bridge.test.js       supervisor 侧 MCP 链路（假 OpenCode 服务）
  config.test.js       配置默认值、补全和报错
  helpers/             测试替身
napcat/                随 Miyu 启动 NapCat 的扩展包
config.example.toml    带注释的配置样例
CHANGELOG/             变更与验收记录
```

## 开发与验证

```bash
pnpm install
pnpm build        # 编译 src/ 到 dist/；dist/ 不入库，改完代码或首次使用前先构建
pnpm typecheck
pnpm test         # node --test tests/*.test.js，使用假 OpenCode 服务
```

普通回归不需要真实模型；改完代码后记得重新构建，并重启或重连 Miyu / OpenCode 里登记的 MCP 进程，让新入口或新工具清单生效。开发和提交约定见 [AGENTS.md](AGENTS.md)，每项变更在 `CHANGELOG/entries/` 留中文记录。
