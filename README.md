# Okashi

用 Okashi（お菓子），你可以在 Miyu 里把开发任务交给 OpenCode，也可以直接在 OpenCode 里指挥宿主。宿主负责派活和验收，你无需单独操作力工。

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
