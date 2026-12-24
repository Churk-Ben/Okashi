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

宿主用 `worker_dispatch` 派活，传项目目录 `directory` 和要求 `prompt`。默认最多等 20 秒，可用 `wait_seconds` 调整，设为 0 就派完即回。还没完成时，用 `worker_wait(worker)` 传入力工 ID 继续等。用 `worker_list` 查力工 ID，用 `worker_status(worker)` 查状态。

这一轮结束后，宿主核对结果。要让同一力工继续做，用 `worker_dispatch` 传原力工 ID `worker` 和新的 `prompt`。

### 汇报、提问和等待

对门户转来的任务，宿主用 `supervisor_report(message)` 汇报进展和结果。需要确认时，用 `supervisor_ask(question)` 提问，发出后立即返回询问 ID。宿主暂停需要确认的操作，可以继续处理其他工作。汇报和提问都可以用 `task` 指定任务。

门户用 `okashi_answer(question, answer)` 回答，`question` 填询问 ID，`answer` 填答复。

转达和提问成功只表示消息已发出。双方通常会自动收到回话，也可以主动等待。

- 门户用 `okashi_wait(task)` 等宿主回话或提问，传任务 ID。
- 宿主用 `supervisor_wait(question)` 等门户答复，传询问 ID。

两者都可以传 `wait_seconds`，默认配置下等 60 秒，最多可等 300 秒。等待超时不会取消任务，可以用原 ID 继续等，无需重新转达或提问。

## 配置与迁移

不建配置文件也能用。需要调整模型、力工权限或等待时长时，参考 [配置示例](config.example.toml) 编辑 `~/.okashi/config.toml`。默认允许力工在项目目录内改文件、运行命令，不会请求审批。只读调查可在 `[worker_agent.codex]` 下设置 `sandbox_mode = "read-only"` 后新建力工。

`OKASHI_HOME` 指定数据目录，默认是 `~/.okashi`。两端应使用同一目录。`OKASHI_CONFIG` 可单独指定配置文件路径。

### 从旧版迁移

- `okashi_delegate` 和 `supervisor_ask` 会忽略旧调用传入的 `wait_seconds`。请删掉这个参数，需要等待时分别在 `okashi_wait` 和 `supervisor_wait` 中传入。若自定义提示词里写了旧用法，也请一并更新。
- 旧配置 `host_agent.reply_wait_seconds` 和 `supervisor_agent.ask_wait_seconds` 仍能读取，但不再生效，可以删除。力工的等待方式不变。
