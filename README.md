# Okashi（お菓子）

用 Okashi，你可以在 Miyu 里把开发任务交给 OpenCode，也可以直接在 OpenCode 里指挥宿主。宿主负责派活和验收，你无需单独操作力工。

- **门户（supervisor）** 转达你的目标、限制和授权范围，向你反馈进展，遇到超出授权的决定先问你。
- **宿主（host）** 拆分任务、安排力工，核对改动和验证结果，向门户汇报。
- **力工（worker）** 按宿主的要求调查、实现、验证或审查，向宿主交付结果。

## 快速开始

准备好 Node.js 24 或更高版本，启动本机的 Miyu 和 OpenCode v2。力工默认使用 Codex CLI，请确认本机可运行。也可以按需[启用 OpenCode 力工](#使用-opencode-力工)。

在两端的 MCP 配置中分别加入下面的 `okashi` 项，保留已有服务。示例用 `npx` 启动，两端请使用同一版本的 Okashi。若已安装 `okashi` 命令，也可以分别使用 `okashi supervisor-mcp` 和 `okashi host-mcp`。

npm 上的版本可能尚未包含 OpenCode 力工功能。启用前，请确认宿主的 `worker_dispatch` 工具已提供 `harness` 和 `model` 参数。

**门户**（Miyu）的 `~/.miyu/etc/config.toml`

```toml
[mcp.okashi]
command = ["npx", "-y", "@churk_ben/okashi", "supervisor-mcp"]
```

**宿主**（OpenCode）的 `opencode.jsonc`

```json
{
  "mcp": {
    "servers": {
      "okashi": {
        "type": "local",
        "command": ["npx", "-y", "@churk_ben/okashi", "host-mcp"]
      }
    }
  }
}
```

重连两端的 MCP 后，在 Miyu 里试试下面的请求，把路径换成你的项目目录。

> 请让宿主查一下 E:/demo 的启动为什么变慢了。只读代码，先别改文件，告诉我原因和建议。

接着说“继续刚才的启动问题，把建议按影响大小排个序”，门户就可以沿用原任务。并行处理多个任务时，带上任务 ID 更容易找对任务。

## 怎么协作

### 转达和续接

门户用 `okashi_delegate` 转达，发出后立即返回任务 ID。新任务传项目目录 `directory` 和指令 `message`，续接时传原任务 ID `task` 和新的 `message`。请带上当前 Miyu 会话 ID `supervisor_session`，以便接收宿主的提问和汇报。

想找回任务，用 `okashi_list` 列出最近的任务，再用 `okashi_status(task)` 查看状态和最近的回话。

### 派活和验收

宿主用 `worker_dispatch` 派活，传项目目录 `directory` 和要求 `prompt`，立即拿到力工 ID。新建时可按任务选 `harness`（`codex` 或已启用的 `opencode`）和 `model`；省略时分别沿用 `worker_agent.backend` 和所选 Harness 的模型配置。

下面是 `worker_dispatch` 的 MCP 参数示例。目录和模型名都是占位值，需换成本机可用值；Codex 用原生模型名，OpenCode 用 `provider/model` 或 `provider/model#variant`，不选 variant 时省略 `#variant`。

```json
{
  "directory": "E:/demo",
  "prompt": "调查启动慢的原因，先别改文件。",
  "harness": "codex",
  "model": "CODEX_MODEL"
}
```

```json
{
  "directory": "E:/demo",
  "prompt": "独立审查启动流程，列出可延迟加载的模块和风险，先别改文件。",
  "harness": "opencode",
  "model": "provider/model#variant"
}
```

每个力工绑定独立的 Codex 线程或 OpenCode 会话，与宿主的通知会话分开。宿主验收后，续派只带原 `worker` 和新 `prompt`，沿用原 Harness、模型、设置和会话。`worker` 填派活返回的实际 ID；需要换 Harness 或模型时新建力工，续派传选择项会被拒绝。

```json
{
  "worker": "w_0123abcd",
  "prompt": "按预期收益给上一轮的建议排序，标出需要实测的部分。"
}
```

力工完成、失败或执行超时后，只通知本轮派活的宿主会话；续派会重新绑定通知对象。`worker_status` 和 `worker_list` 可查看记录中的 Harness、所选模型及原生会话。

你也可以说：“如果两分钟还没查完，先告诉我进度。”宿主用 `worker_watch(worker, after_seconds: 120)` 设置一次提醒。到点还没结束，宿主会收到当前进度，可以再设提醒。提前结束就只收结果。

提醒默认在 60 秒后发给本轮派活的宿主会话，只能由该会话在同一 `host-mcp` 进程中设置或取消。重新设置会覆盖上次提醒，`worker_watch(worker, cancel: true)` 只取消提醒。提醒不会中断力工，也不影响结束通知；重连不会恢复旧提醒。

### 汇报、提问和等待

对门户转来的任务，宿主用 `supervisor_report(message)` 汇报进展和结果。需要确认时，用 `supervisor_ask(question)` 提问，发出后立即返回询问 ID。宿主暂停需要确认的操作，可以继续处理其他工作。汇报和提问都可以用 `task` 指定任务。

门户用 `okashi_answer(question, answer)` 回答，`question` 填询问 ID，`answer` 填答复。

转达、派活和提问成功只表示消息已发出。通常会自动收到回话，需要时也可以主动等：

- 门户用 `okashi_wait(task)` 等宿主回话或提问，传任务 ID。
- 宿主用 `supervisor_wait(question)` 等门户答复，传询问 ID。
- 宿主用 `worker_wait(worker)` 等力工回话，传力工 ID。用 `worker_list` 找回 ID，用 `worker_status(worker)` 查看状态。

三个等待工具都可以传 `wait_seconds`，默认配置下等 60 秒，最多可等 300 秒。等待超时只结束这次等待，不会取消任务，可以用原 ID 继续等。

`worker_agent.turn_timeout_seconds` 控制力工单轮执行时限，默认 0（不限时）。执行超时会记为 `failed` 并通知宿主。Okashi 会请求中止 Codex，或在核对输入归属后尝试撤回或中止 OpenCode 任务。超时不能证明执行已停止。请先核实原生会话和已有操作，再决定是否续派或新建，避免重复执行。

## 配置与迁移

不建配置文件也能用，默认新力工使用 Codex。需要调整模型、力工权限或等待时长时，参考 [配置示例](config.example.toml) 编辑 `~/.okashi/config.toml`。Codex 默认可在项目目录内改文件、运行命令，不请求审批；只读调查可在 `[worker_agent.codex]` 下设置 `sandbox_mode = "read-only"` 后新建 Codex 力工。

`OKASHI_HOME` 指定数据目录，默认是 `~/.okashi`。两端应使用同一目录。`OKASHI_CONFIG` 可单独指定配置文件路径。

### 使用 OpenCode 力工

保留 `worker_agent.backend = "codex"`，只启用按任务选择 OpenCode：

```toml
[worker_agent.opencode]
enabled = true
```

启用并默认使用 OpenCode，则设置：

```toml
[worker_agent]
backend = "opencode"
```

Okashi 复用已运行的 OpenCode v2 服务，为力工创建独立会话。可在 `[worker_agent.opencode]` 设置 `agent`、`model`；留空时使用 OpenCode 原生默认值，不继承 `[host_agent.opencode]` 的宿主选项。OpenCode 按会话中止执行，请避免同时手动操作力工会话。

两种 Harness 的权限相互独立。OpenCode 沿用原生权限，不受 Codex 的沙箱或审批设置约束；把 Codex 设为只读不会限制 OpenCode。派只读任务前，应核对所选 Harness 的实际权限。

### 从旧版迁移

- 门户和宿主都需使用 Node.js 24 或更高版本。升级到包含这些变更的同一版本后，重连 MCP 刷新工具，确认 `worker_dispatch` 已显示 `harness`、`model`。不要让旧版 `host-mcp` 续派 OpenCode 力工记录。
- 配置仍为 v1，旧配置默认使用 Codex。旧力工记录没有 `harness` 时按 Codex 读取，原 `threadID`、`settings` 保留；缺少设置快照时按当前 Codex 配置执行。新力工续派沿用创建时的设置，不因配置变化改派。
- 禁用 OpenCode 须同时设置 `[worker_agent]` 的 `backend = "codex"` 和 `[worker_agent.opencode]` 的 `enabled = false`；禁用后不能新派或续派 OpenCode 力工，仍可查询已有结果。
- Harness、模型或服务不可用时，先按安全提示核对安装、配置、原生选项和权限，再用 `worker_status` 查看已有执行。Okashi 不会自动切换 Harness 或模型。OpenCode 会话缺失或结果不明时不会重建或重做；失败记录缺少原生会话 ID 时不能续派，需核实执行结果后再新建。
- `okashi_delegate`、`supervisor_ask` 和 `worker_dispatch` 会忽略旧调用传入的 `wait_seconds`。请只在等待工具中传入这个参数，并更新使用旧写法的自定义提示词。
- 旧配置 `host_agent.reply_wait_seconds`、`supervisor_agent.ask_wait_seconds` 和 `worker_agent.dispatch_wait_seconds` 仍能读取，但不再生效，可以删除。
- 旧力工未记录派活会话时，宿主用 `worker_status` 或 `worker_wait` 取回结果。下一轮从 OpenCode 派活即可接收通知。
