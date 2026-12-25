# 回传发布版本并统一握手版本

- 日期：2026-12-25
- 贡献者：Churk_Ben、Astra、Sol（Codex）
- 关联 PR：[#32](https://github.com/Churk-Ben/Okashi/pull/32)（同步 dev）、[#33](https://github.com/Churk-Ben/Okashi/pull/33)（同步 nightly 与统一握手版本）

## 变更与兼容性

- 从 `main` 的 `v0.4.0` 提交经 `dev` 回传 `package.json` 版本及 0.3.0、0.4.0 两份发布说明。保留开发分支上的 ACP 变更，没有重新发布或移动标签。
- 宿主与门户的 MCP `serverInfo.version`、Miyu `hello` 的 `head.version` 和 `check-release` 共享包根的版本信息。按模块位置定位清单，启动目录不影响结果。重启 MCP 即可生效，无配置和会话迁移。
- 新增只读工作流 `version.yml`。推送或提 PR 到 `dev`、`nightly` 时，以 `origin/main` 的版本调用 `check-release`，并比较整个发布说明目录。工作流进入 `main` 后，向 `main` 推送时会对尚未回传的分支发出警告。回传仍由维护者通过 PR 完成。标签发布流程保持原样。

## 验证

- 在 `d4e50f3` 隔离复现：两端 MCP 和 Miyu 握手均为 0.1.0，清单为 0.2.0。复用原桥接用例，读取清单独立核对 SDK 握手和替身收到的 `hello`，不增加进程或用例。
- Node.js 24.22.3，日常 `npm run build`、`node --test tests/bridge.test.js`：8/8 通过，13.716 秒。完整 `npm run typecheck`、`npm run build`、`npm test`、`npm run format:check`：20/20 通过，无跳过，18.219 秒。
- 干净副本冻结安装、构建、`npm pack`，再在独立目录安装 tarball。核对清单在包内，实际启动两端 MCP，两个 SDK 握手和 Miyu 替身收到的版本均为 0.4.0；13 个工具及 ACP 替身跨进程执行通过。
- `node dist/cli.js check-release v0.4.0` 通过。隔离副本直接执行工作流脚本：拒绝旧版 0.2.0，拒绝版本正确但缺失 0.3.0 说明的提交。核对历史说明与 `main` 逐字节一致。
