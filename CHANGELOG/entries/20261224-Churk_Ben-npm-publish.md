# 准备发到 npm：okashi 命令入口与 npx 用法

| 日期 | 贡献者 | 关联 PR |
| --- | --- | --- |
| 2026-12-24 | Churk_Ben | 待创建 |

## 变更

把 Okashi 的 MCP 服务整理成可以发到 npm、用 npx 直接拉起的包（包名 `okashi`，只带胶水代码，`napcat/` 不进包）。

- 新增 `src/cli.ts`：`okashi <supervisor-mcp|host-mcp>` 按角色启动对应 MCP 服务（stdio），也是包里的 `bin` 入口；不带参数或 `--help` 打印用法。
- `package.json`：去掉 `private`，加 `bin`（`okashi` → `dist/cli.js`）、`files`（`dist`、`config.example.toml`、`README.md`）、`engines.node >= 20`、`license: MIT`、`repository` 和 `prepublishOnly: npm run build`。
- README 补「用 npx 跑 MCP 服务」一节：`npx -y okashi supervisor-mcp` / `npx -y okashi host-mcp`，以及 Miyu 的 `[mcp.okashi]` 和 OpenCode 的 `mcp.servers.okashi` 登记写法；配置和记录仍在 `~/.okashi`，不随包走。

## 兼容性与迁移

- 本机现有入口（直接 `node dist/supervisor-mcp.js` / `dist/host-mcp.js`）照旧可用；想换成 npx 方式的话改两处入口配置即可。
- 包依赖里有 `@openai/codex`（带平台原生二进制），装包时会一并下载；host 侧用不到 worker 的人可以不管，但这会占磁盘。
- 发布本身尚未进行：这台机器的 npm 没登录（`npm whoami` 报 `ENEEDAUTH`），需要先 `npm login --registry=https://registry.npmjs.org`。

## 验证

- `pnpm build`、`node dist/cli.js --help`、`node --test tests/*.test.js`（7 个用例）通过。
- `npm pack --dry-run` 列出 12 个文件（README、config.example.toml、dist/*.js、package.json），约 16.6 kB，不含 `napcat/`、`src/`、`tests/`。

## 许可证

- 2026-12-24：按挼挼要求改用 MITNC-1.0（MIT + NO CLAUDE License，https://github.com/the-shop/mitnc）：MIT 式许可但排除 Anthropic 及其关联方，并保留文本与数据挖掘权利。LICENSE 放 MITNC-1.0 全文，package.json 的 license 写 LicenseRef-MITNC-1.0。
