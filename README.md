# Okashi（お菓子）

用 Okashi，你可以在 Miyu 里把开发任务交给 OpenCode，也可以直接在 OpenCode 里指挥宿主。宿主负责派活和验收，你无需单独操作力工。

- **门户（supervisor）** 转达你的目标、限制和授权范围，向你反馈进展，遇到超出授权的决定先问你。
- **宿主（host）** 拆分任务、安排力工，核对改动和验证结果，向门户汇报。
- **力工（worker）** 按宿主的要求调查、实现、验证或审查，向宿主交付结果。

## 快速开始

准备好 Node.js 20 或更高版本，启动本机的 Miyu 和 OpenCode v2，确保力工能使用 Codex CLI。

在两端的 MCP 配置中分别加入下面的 `okashi` 项，保留已有服务。示例用 `npx` 启动，两端请使用同一版本的 Okashi。若已安装 `okashi` 命令，也可以分别使用 `okashi supervisor-mcp` 和 `okashi host-mcp`。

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

宿主用 `worker_dispatch` 派活，传项目目录 `directory` 和要求 `prompt`，立即拿到力工 ID。力工干活期间，你可以继续补充要求。力工完成、失败或超时时，派活的宿主会话会收到通知。宿主核对结果后，可以用原力工 ID `worker` 和新的 `prompt` 继续派活。

你也可以说：“如果两分钟还没查完，先告诉我进度。”宿主用 `worker_watch(worker, after_seconds: 120)` 设置一次提醒。到点还没结束，宿主会收到当前进度，可以再设提醒。提前结束就只收结果。

提醒默认在 60 秒后发给本轮派活的宿主会话。重新设置会覆盖上次提醒，`worker_watch(worker, cancel: true)` 只取消提醒。提醒不会中断力工，也不影响结束通知。

### 汇报、提问和等待

对门户转来的任务，宿主用 `supervisor_report(message)` 汇报进展和结果。需要确认时，用 `supervisor_ask(question)` 提问，发出后立即返回询问 ID。宿主暂停需要确认的操作，可以继续处理其他工作。汇报和提问都可以用 `task` 指定任务。

门户用 `okashi_answer(question, answer)` 回答，`question` 填询问 ID，`answer` 填答复。

转达、派活和提问成功只表示消息已发出。通常会自动收到回话，需要时也可以主动等：

- 门户用 `okashi_wait(task)` 等宿主回话或提问，传任务 ID。
- 宿主用 `supervisor_wait(question)` 等门户答复，传询问 ID。
- 宿主用 `worker_wait(worker)` 等力工回话，传力工 ID。用 `worker_list` 找回 ID，用 `worker_status(worker)` 查看状态。

三个等待工具都可以传 `wait_seconds`，默认配置下等 60 秒，最多可等 300 秒。等待超时不会取消任务，可以用原 ID 继续等。要限制力工单轮执行时长，可设置 `worker_agent.turn_timeout_seconds`，默认不限时。

## 配置与迁移

不建配置文件也能用。需要调整模型、力工权限或等待时长时，参考 [配置示例](config.example.toml) 编辑 `~/.okashi/config.toml`。默认允许力工在项目目录内改文件、运行命令，不会请求审批。只读调查可在 `[worker_agent.codex]` 下设置 `sandbox_mode = "read-only"` 后新建力工。

`OKASHI_HOME` 指定数据目录，默认是 `~/.okashi`。两端应使用同一目录。`OKASHI_CONFIG` 可单独指定配置文件路径。

### 从旧版迁移

- `okashi_delegate`、`supervisor_ask` 和 `worker_dispatch` 会忽略旧调用传入的 `wait_seconds`。请只在等待工具中传入这个参数，并更新使用旧写法的自定义提示词。
- 旧配置 `host_agent.reply_wait_seconds`、`supervisor_agent.ask_wait_seconds` 和 `worker_agent.dispatch_wait_seconds` 仍能读取，但不再生效，可以删除。
- 旧力工未记录派活会话时，宿主用 `worker_status` 或 `worker_wait` 取回结果。下一轮从 OpenCode 派活即可接收通知。
