# 整理源码目录并用 commander 提供 CLI 子命令

| 日期 | 贡献者 | 关联 PR |
| --- | --- | --- |
| 2026-12-24 | Churk_Ben | 待补 |

## 变更

- 整理 `src/` 目录：`cli.ts`、`supervisor-mcp.ts`、`host-mcp.ts` 保留为入口文件；协作核心模块 `ask.ts`、`bridge.ts`、`config.ts`、`opencode.ts`、`store.ts`、`worker.ts` 移入 `src/core/`；CLI 维护命令放入 `src/commands/`。
- `src/cli.ts` 改用 `commander` 解析子命令，保留 `supervisor-mcp`、`host-mcp`，并新增 `check-release [tag]`；不填标签时读取 `GITHUB_REF_NAME`。不带参数或 `--help` 打印帮助，未知子命令返回非零退出码。
- 删除 `scripts/check-release.mjs` 和 `pnpm check:release`，把发布检查迁入 `src/commands/check-release.ts`，由 `okashi check-release` 调用；`.github/workflows/publish.yml` 改为先构建再运行 `node dist/cli.js check-release "$GITHUB_REF_NAME"`。
- `package.json` 只保留开发者向脚本：`build`、`typecheck`、`test` 和发布生命周期 `prepublishOnly`；新增运行期依赖 `commander@^14.0.3`（支持 `engines.node >= 20`）。

## 兼容性与迁移

- `bin` 仍为 `okashi → dist/cli.js`；已发布的 `npx -y @churk_ben/okashi supervisor-mcp` 和 `npx -y @churk_ben/okashi host-mcp` 用法不变。
- 构建后的 `dist/supervisor-mcp.js` 和 `dist/host-mcp.js` 入口路径保持不变，仍可直接用 `node` 启动。
- 本地发版检查从 `pnpm check:release v<版本>` 改为 `node dist/cli.js check-release v<版本>`（或在仓库内构建后运行 `okashi check-release`）；CI 工作流已同步。
- 内部模块编译路径从 `dist/<模块>.js` 变为 `dist/core/<模块>.js`，仓库测试已同步；对外只承诺 `bin`、`dist/cli.js` 子命令和两个 MCP 入口，未提供内部模块的公开导入接口。

## 验证

- `pnpm typecheck`、`pnpm build`、`pnpm test`（7 个用例）通过；supervisor 集成测试改为经 `dist/cli.js supervisor-mcp` 启动。
- `node dist/cli.js`、`node dist/cli.js --help`、`node dist/cli.js host-mcp`（列出 6 个工具）、未知子命令退出码 1 均符合预期。
- `node dist/cli.js check-release v0.1.1` 通过；版本不一致、格式错误、缺少标签和设置 `GITHUB_REF_NAME=v0.1.1` 的行为符合预期。
- 清理 `dist/` 后重新构建通过；`npm pack --dry-run` 列出 14 个文件；在临时目录实际安装打包产物后，包内 `dist/cli.js --help` 和 `node_modules/.bin/okashi --help` 均可运行。
