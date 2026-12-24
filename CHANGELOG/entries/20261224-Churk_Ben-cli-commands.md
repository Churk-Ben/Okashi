# 整理源码目录并用 commander 提供 CLI 子命令

| 日期 | 贡献者 | 关联 PR |
| --- | --- | --- |
| 2026-12-24 | Churk_Ben | #4 |

## 变更

- 整理 `src/` 目录：`cli.ts`、`supervisor-mcp.ts`、`host-mcp.ts` 保留为入口文件；协作核心模块 `ask.ts`、`bridge.ts`、`config.ts`、`opencode.ts`、`store.ts`、`worker.ts` 移入 `src/core/`；CLI 维护命令放入 `src/commands/`。
- `src/cli.ts` 改用 `commander` 解析子命令，保留 `supervisor-mcp`、`host-mcp`，并新增 `check-release [tag]`；不填标签时读取 `GITHUB_REF_NAME`。不带参数或 `--help` 打印帮助，未知子命令返回非零退出码。
- 删除 `scripts/check-release.mjs` 和 `pnpm check:release`，把发布检查迁入 `src/commands/check-release.ts`，由 `okashi check-release` 调用；`.github/workflows/publish.yml` 改为先构建再运行 `node dist/cli.js check-release "$GITHUB_REF_NAME"`。
- `package.json` 只保留开发者向脚本：`build`、`typecheck`、`test` 和发布生命周期 `prepublishOnly`；新增运行期依赖 `commander@^14.0.3`（支持 `engines.node >= 20`）。
- 重写 `README.md`，按当前实现说明角色、npx 启动、配置、MCP 工具、协作流程、CLI 子命令、目录结构和开发验证，不再写具体智能体名称。
- 清理代码、默认标签、提示文案、`config.example.toml`、`package.json` 描述和测试注释中写死的具体智能体名称；默认 `label` 改为「门户」「宿主」「力工」，回话与提问文案继续取配置里的 `label`。
- 接入 Prettier：新增 `prettier@^3.10.3` devDependency，适用化 `prettier.config.ts`（沿用项目原有的双引号、无分号风格）和 `.prettierignore`（去掉其他项目的 vitepress、Python 等条目，补充 `.okashi/` 本地数据忽略），并格式化主要代码。
- 新增 `pnpm format` / `pnpm format:check` 开发者快捷入口；新增 `.githooks/pre-commit`，提交前只对暂存文件运行 Prettier 并重新加入暂存区；新增 CLI 子命令 `okashi hooks install`，把当前仓库的 `core.hooksPath` 指向 `.githooks`，不在 Git 仓库时给出中文报错。

## 兼容性与迁移

- `bin` 仍为 `okashi → dist/cli.js`；已发布的 `npx -y @churk_ben/okashi supervisor-mcp` 和 `npx -y @churk_ben/okashi host-mcp` 用法不变。
- 构建后的 `dist/supervisor-mcp.js` 和 `dist/host-mcp.js` 入口路径保持不变，仍可直接用 `node` 启动。
- 本地发版检查从 `pnpm check:release v<版本>` 改为 `node dist/cli.js check-release v<版本>`（或在仓库内构建后运行 `okashi check-release`）；CI 工作流已同步。
- 内部模块编译路径从 `dist/<模块>.js` 变为 `dist/core/<模块>.js`，仓库测试已同步；对外只承诺 `bin`、`dist/cli.js` 子命令和两个 MCP 入口，未提供内部模块的公开导入接口。
- 配置兼容：三个槽位的 `backend` 默认值与允许值保持不变（配置里的后端标识沿用原值），默认绑定关系、等待参数、存储格式和已有配置都不受影响；只有未显式配置 `label` 时，默认显示标签从原具体名称变为「门户」「宿主」「力工」，需要旧称呼可在配置里设置 `label`。
- 历史 `CHANGELOG/entries/` 按原记录保留，不回改已有条目；`AGENTS.md` 未改动。
- Prettier 和钩子只涉及开发流程，不新增运行期依赖或常驻服务；不使用 `prepare`/`postinstall` 生命周期脚本，避免 `pnpm install` 或安装已发布包时触发安装脚本警告或失败。克隆仓库并构建后需手动运行一次 `okashi hooks install`（或 `node dist/cli.js hooks install`）启用本地钩子。

## 验证

- `pnpm typecheck`、`pnpm build`、`pnpm test`（7 个用例）通过；supervisor 集成测试改为经 `dist/cli.js supervisor-mcp` 启动。
- `node dist/cli.js`、`node dist/cli.js --help`、`node dist/cli.js host-mcp`（列出 6 个工具）、未知子命令退出码 1 均符合预期。
- `node dist/cli.js check-release v0.1.1` 通过；版本不一致、格式错误、缺少标签和设置 `GITHUB_REF_NAME=v0.1.1` 的行为符合预期。
- 清理 `dist/` 后重新构建通过；`npm pack --dry-run` 列出 14 个文件；在临时目录实际安装打包产物后，包内 `dist/cli.js --help` 和 `node_modules/.bin/okashi --help` 均可运行。
- README 改写后检查相对链接存在；除保留的历史条目、`AGENTS.md` 和后端配置标识外，源码、配置样例、测试与 README 中无具体智能体名称残留。
- 改动默认标签后重新执行 `pnpm typecheck`、`pnpm build`、`pnpm test`（7 个用例）通过。
- Prettier 接入后执行 `pnpm format`、`pnpm format:check`、`pnpm typecheck`、`pnpm build`、`pnpm test`（7 个用例）通过；`node dist/cli.js hooks install` 把 `core.hooksPath` 设为 `.githooks`；验证 pre-commit 钩子会格式化暂存文件并重新暂存，且不改动被忽略的 Markdown。`npm pack` 并在临时目录安装产物正常，不再触发安装脚本警告。
