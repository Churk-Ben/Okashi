# 将 Node.js 最低支持版本提高到 24

| 日期       | 贡献者           | 关联 PR                                            |
| ---------- | ---------------- | -------------------------------------------------- |
| 2026-12-25 | Churk_Ben、Astra | [#20](https://github.com/Churk-Ben/Okashi/pull/20) |

## 变更与迁移

- `package.json` 的 `engines.node` 从 `>=20` 调整为 `>=24`，与发布工作流和 `@types/node` 的主版本一致。依赖及锁文件无变化。
- 使用 Node.js 20 至 23 的环境需先升级，启用严格版本校验的包管理器可能拒绝安装。请同时核对门户与宿主启动 MCP 时使用的 Node.js 版本。配置和会话数据无需迁移。
- [快速开始](../../README.md#快速开始)已同步 Node.js 24 要求，并提醒门户和宿主使用同一版本的 Okashi。

## 验证

- Linux、Node.js 24.22.3、pnpm 12.26.0。用 `git archive f341a05` 导出独立目录并替换为本次 `package.json`。`pnpm install --offline --frozen-lockfile`、`npm run typecheck`、`npm run build`、`npm test`（12/12，6.213 秒）通过。
- `npm pack --offline` 后在空项目运行 `pnpm --config.engine-strict=true add --offline --prod <本地包>`，确认安装包声明 `>=24`。在隔离的 HOME 下用安装的 `okashi` 命令启动 MCP，门户、宿主分别加载 5 个和 8 个工具。
