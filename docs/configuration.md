# 配置与迁移

[返回首页](../README.md) · [协作与工具](collaboration.md)

本文描述当前 `nightly` 源码。源码包清单仍标为 `0.4.0`，已发布的 npm `@churk_ben/okashi@0.4.0` 使用旧 Codex SDK / OpenCode HTTP 力工方案，尚不包含这里的 ACP 派活能力。门户和宿主应使用当前源码的同一构建，不能只凭版本号判断能力。

## 配置文件

默认读取 `~/.okashi/config.toml`，完整字段见[配置示例](../config.example.toml)。`OKASHI_HOME` 更改数据目录及默认配置位置；`OKASHI_CONFIG` 优先指定配置文件。门户和宿主应使用相同的数据目录，任务、询问和力工记录分别保存在其中的 `tasks/`、`questions/`、`workers/`。

配置严格校验：未知字段、错误类型或不合法的值都会报错，读取或解析失败不会退回默认值继续执行。文件不存在时使用 v1 默认值；配置变更会在后续读取时重新加载，已有会话不会因此重发初始提示词。

## 门户与宿主

门户固定对接 Miyu，宿主固定对接已运行的 OpenCode v2，两者均不通过 ACP。`[supervisor_agent]` 和 `[host_agent]` 可省略并沿用默认值。

- Miyu 连接沿用 `MIYU_HOME`，默认 `~/.miyu`，运行期认证从 Miyu 自己的注册信息读取。
- OpenCode 服务注册文件依次选择 `OKASHI_OC_SERVICE`、`host_agent.service_file`、`$XDG_STATE_HOME/opencode/service.json`；未设 `XDG_STATE_HOME` 时使用 `~/.local/state/opencode/service.json`。连接地址及密码从注册文件读取，不放进 Okashi 配置。
- `[host_agent.opencode]` 的 `agent`、`model` 留空时跟随 OpenCode 默认值。宿主模型格式为 `provider/model` 或 `provider/model#variant`，与 ACP 力工模型的规则不同。
- `label` 调整角色显示名。宿主和力工的 `initial_prompt` 只拼在各自新会话的第一条指令前，设为 `""` 可关闭；它不是权限控制。

## 启用 ACP 力工

没有配置文件时使用 v1 默认值。文件中未写 `version` 或写了 `version = 1` 时，整个文件按 v1 校验，不能混入 v2 档案。v1 可转达任务、查询记录和等待，但不能新派或续派力工。旧 worker 字段只用于兼容读取，不会生成 ACP 档案，也不会转换旧权限。

派活须显式设置 `version = 2`，并在 `[worker_agent]` 中同时提供 `backend` 和 `agents`。`backend` 是默认档案名，必须指向一个显式 `enabled = true` 的档案；只写版本号或留空默认档案都会被拒绝。

下面的 v2 示例显式指定了模型。`local` 是自定义档案名；程序路径和 `MODEL_ID` 都是占位值，使用前换成外部预装程序及其 ACP 模型选项值。

```toml
version = 2

[worker_agent]
backend = "local"

[worker_agent.agents.local]
command = "/absolute/path/to/acp-agent"
enabled = true
model = "MODEL_ID"
```

agent 必须在 Okashi 外预装，能以 stdio 协商稳定 ACP v1。`command` 填可执行程序路径或名称，启动参数另放在字符串数组 `args` 中，不经 shell 解释。Okashi 不下载 agent，也不接受 `npx`、`bunx` 或包管理器的下载、安装入口。配置能解析不代表 agent 已兼容或能完成认证。

每个档案的 `enabled` 默认 `false`、`args` 默认 `[]`、`model` 默认 `""`、`options` 默认 `{}`。新建力工可用 `harness` 选择其他已启用档案，并用 `model` 覆盖该档案模型；省略时沿用默认档案及其模型。工具参数见[协作与工具](collaboration.md)。

### 模型、选项与续派

力工的模型和选项值都是 agent 返回的不透明字符串，Okashi 不拆分 `provider/model#variant`，也不猜测替代值。模型使用档案的 `model` 字段，不能写成 `options.model`；其他选项写在 `[worker_agent.agents.<档案名>.options]`，键必须是 agent 公布的真实配置 ID，值必须是其可选值。

当前执行端要求 agent 提供可核对的 `configOptions` 选择项及非空的实际 `model`。显式选择后必须确认已生效；即使 `model` 留空，也必须能确认 agent 的当前模型，否则拒绝投递。只有旧式模型或模式接口、没有所需配置项的 agent，不能仅凭“支持 ACP”认定可用。

续派只带原力工 ID 和新指令，沿用原生会话及已确认设置。档案须仍启用，原项目目录以及档案的命令、参数、模型和选项须保持一致；实际设置漂移也会阻断续派。每轮使用独占 stdio 子进程，续派还要求 agent 支持恢复或加载原会话；不支持时直接失败，不另建会话、不自动重投或切换 agent。

## 认证与权限边界

先在 Okashi 外完成 agent 自身的认证和权限配置。Okashi 不执行 ACP 登录，不支持任意 `env` 或凭证字段；子进程只继承 `PATH`、系统和临时目录等启动环境，不透传 `HOME`、`USERPROFILE` 或 API 密钥变量。应确认 agent 在这一启动环境中仍能取得自己的认证；不要把密钥塞进 `command`、`args`、`options`、提示词或回话。

Okashi 对每个 ACP 权限请求选择拒绝本次操作（`reject_once`），无法安全选择时返回取消。客户端不开放文件读写和终端能力。agent 的内置工具仍受它自身及系统的权限控制，Okashi 不提供沙箱。旧 `sandbox_mode`、`approval_policy` 等不能搬入 v2 或自动转换；只读要求必须核对 agent 的真实限制，不能靠提示词或模式名称保证。

转达或派活的指令、标题及询问的首次答复中如含可识别的凭证，会在保存和投递前被拒绝。提问、汇报、回话及通知会过滤可识别的凭证格式。过滤无法识别所有秘密，也不会清洗历史文件，请妥善保护数据目录。

## 从旧版迁移

先核实在途操作并备份配置及数据目录。保留原记录，按[配置示例](../config.example.toml)另备 v2 配置。两端切换到同一源码构建和新配置后重连 MCP，先用 `okashi_list`、`worker_list` 核对原记录。只需转达和查询时可以保留有效的 v1 配置。

迁入 v2 时移除旧 `[worker_agent.codex]`、`[worker_agent.opencode]`、`worker_agent.session`，模型和权限分别按新 agent 的实际能力核对。旧配置中的默认沙箱或审批策略不会继续约束 ACP 力工。

| 旧记录                                      | 当前可用范围                                                                                                        |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 缺少本轮原生输入 ID 的旧任务                | 仅查询已保存的回话、询问和状态；不能续接、追加汇报或新询问，不补拉历史原生正文或自动重发。                          |
| 关联上述旧任务的询问                        | 可查看已保存状态，不能提交新答复；已有答复仍可读取，不自动重新唤醒。                                                |
| Codex SDK / OpenCode HTTP 力工，包括 `done` | 仅查询记录和已有结果，不能续派或把旧线程、会话标识当作 ACP 会话恢复。核实原执行及已有副作用后，再决定是否新建力工。 |

旧力工没有派活宿主会话时，使用 `worker_status` 或 `worker_wait` 查看已有记录，不能通过续派旧力工补回通知绑定。新建 ACP 力工后，每轮通知绑定本轮派活的宿主会话。

旧调用在 `okashi_delegate`、`supervisor_ask`、`worker_dispatch` 中传入的 `wait_seconds` 不再控制等待，请只在等待工具中传入，并同步更新自定义提示词。旧配置等待字段按下表清理：

| 字段                                                                 | 兼容行为                                    |
| -------------------------------------------------------------------- | ------------------------------------------- |
| `host_agent.reply_wait_seconds`、`supervisor_agent.ask_wait_seconds` | v1、v2 仍按旧范围校验，读取后丢弃，可删除。 |
| `worker_agent.dispatch_wait_seconds`                                 | 仅 v1 兼容读取并丢弃，迁入 v2 必须删除。    |

## 等待、提醒与收尾

| 配置节               | 对应等待工具      | 默认等待 / 上限（秒） |
| -------------------- | ----------------- | --------------------- |
| `[host_agent]`       | `okashi_wait`     | 60 / 300              |
| `[supervisor_agent]` | `supervisor_wait` | 60 / 300              |
| `[worker_agent]`     | `worker_wait`     | 60 / 300              |

各节的 `wait_seconds`、`max_wait_seconds` 接受 0 到 3600 的整数，单次等待受配置上限约束。零等待只读快照；等待超时或取消等待工具的 MCP 请求只结束本次等待，不取消任务、询问、力工执行或提醒，可凭原 ID 继续查询。游标和工具用法见[协作与工具](collaboration.md)。

`worker_watch` 是一次性提醒，默认 60 秒后仍在运行才通知，可设为 1 到 86400 秒。只有本轮派活的宿主会话在同一 `host-mcp` 进程内可以设置或取消；重设覆盖原提醒，取消只取消提醒，提前结束则清除提醒。提醒不改变执行时限或结束通知，重连不会恢复提醒。未收到通知时先查状态，不要重复派活。

`worker_agent.turn_timeout_seconds` 接受 0 到 3600 的整数，默认 0（不限时）。执行超时会记为 `failed`，并请求取消；`host-mcp` 正常关闭时也会取消本进程拥有的执行并清理 stdio 子进程。取消已发送、连接断开或进程被结束，都不能单独证明原执行已停止。

收尾未确认时只能查询，不能续派；异常退出遗留的 `running` 记录也不会自动重做。先用状态和原生会话核实已有执行结果，再决定后续操作。即使显示 `done`，也只表示力工执行完成，仍需宿主验收。
