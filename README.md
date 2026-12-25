# Okashi

用 Okashi（お菓子），你可以在 Miyu 里把开发任务交给 OpenCode，也可以直接在 OpenCode 里指挥宿主。宿主负责派活和验收，你无需单独操作力工。

- **门户（supervisor）** 转达你的目标、限制和授权范围，向你反馈进展，遇到超出授权的决定先问你。
- **宿主（host）** 拆分任务、安排力工，核对改动和验证结果，向门户汇报。
- **力工（worker）** 按宿主的要求调查、实现、验证或审查，向宿主交付结果。

## 先选版本

两端都需要 **Node.js 24 或更高版本**。启动本机的 Miyu 和 OpenCode v2，让两个 MCP 服务使用同一份 Okashi 和同一数据目录（默认 `~/.okashi`）。

- **npm [0.4.0](https://github.com/Churk-Ben/Okashi/releases/tag/v0.4.0)**：使用配置 v1，力工默认用 Codex，也可启用 OpenCode。下面的 `npx` 示例固定使用此版本。该版 MCP 握手仍显示 `0.1.0`，请以实际安装的包为准。
- **[nightly 源码](https://github.com/Churk-Ben/Okashi/tree/nightly)**：包版本仍为 `0.4.0`，力工已改用预装的 ACP 程序。无配置或配置 v1 可转达和查询；派活须用配置 v2 显式启用档案。请勿与发布版混用。

## 接入两端

将以下条目合入现有配置，保留其他 MCP 服务。**Miyu** 的 `~/.miyu/etc/config.toml`：

```toml
[mcp.okashi]
command = ["npx", "-y", "@churk_ben/okashi@0.4.0", "supervisor-mcp"]
```

**OpenCode** 的 `opencode.jsonc`：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "okashi": {
        "type": "local",
        "command": ["npx", "-y", "@churk_ben/okashi@0.4.0", "host-mcp"]
      }
    }
  }
}
```

**使用源码时**，在 `nightly` 仓库根目录用 pnpm 12 执行 `pnpm install --frozen-lockfile`，再运行 `npm run build`。若 pnpm 提示依赖发布时间过近，请等到符合安装策略后再试。

构建成功后，将两个 `command` 数组的前三项替换为 `"node", "/绝对路径/Okashi/dist/cli.js"`，填入实际路径，保留末尾的子命令。首次试用建议给两端指定相同的独立 `OKASHI_HOME`。

## 发出第一个请求

重连两端 MCP，在 Miyu 里发出请求，把路径换成项目的绝对路径：

> 请让宿主查一下 E:/demo 的启动为什么变慢了。只读代码，先别改文件，告诉我原因和建议。

接着说“继续刚才的启动问题，把建议按影响大小排个序”。并行处理多个任务时，请带上任务 ID。只读要求还需在执行端落实权限。

## 源码指南

npm 包不含 `docs/`。请在与本页对应的源码分支或本地检出目录中按路径查阅：

- `docs/collaboration.md`：派活、询问、回执与等待。
- `docs/configuration.md`：ACP 力工、权限边界与旧记录的只读限制。完整字段见[配置示例](https://github.com/Churk-Ben/Okashi/blob/nightly/config.example.toml)。
