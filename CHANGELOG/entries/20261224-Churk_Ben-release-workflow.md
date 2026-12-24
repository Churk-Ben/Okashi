# 发布流程用 CHANGELOG 自动创建 GitHub Release

| 日期 | 贡献者 | 关联 PR |
| --- | --- | --- |
| 2026-12-24 | Churk_Ben | 待创建 |

## 变更

- 改造 `.github/workflows/publish.yml`：推 `v*` 标签时先校验标签、包版本和发布说明，构建并测试后发布 npm，再用 `CHANGELOG/releases/<version>.md` 作为正文创建或更新 GitHub Release。工作流文件名保持不变，继续匹配 npm Trusted Publisher 的登记。
- 新增 `scripts/check-release.mjs` 和 `pnpm check:release`：检查 `vX.Y.Z` 标签格式、标签与 `package.json` 版本一致、对应发布说明存在且包含 `# <版本>` 标题与「## 变更」条目、发布说明里的相对链接目标存在。
- npm 发布步骤在同一版本已存在于 npm 时跳过，配合 GitHub Release 的更新分支，标签重跑不会因重复发布中断发布说明同步。

## 兼容性与迁移

- 不新增服务、运行期依赖或常驻进程；脚本仅使用 Node 内置模块。
- 以后发版仍需先把 `package.json` 版本改好并整理 `CHANGELOG/releases/<version>.md`，在目标提交上打 `v<version>` 标签推送；标签与版本或发布说明不一致时会在发布前失败。
- 已发布的 `v0.1.1` 没有对应的 GitHub Release；工作流上线后如需补齐，可手动用 `gh release create v0.1.1 --notes-file CHANGELOG/releases/0.1.1.md` 创建。

## 验证

- `pnpm check:release v0.1.1` 通过；`v0.1.2`（版本不一致）、`0.1.1`（格式错误）以及临时副本缺发布说明时均按预期失败并给出中文错误。
- `pnpm typecheck`、`pnpm build`、`pnpm test`（7 个用例）通过。
- 用 Python `yaml.safe_load` 解析 `.github/workflows/publish.yml` 通过。
- 实际推标签触发 GitHub Release 的链路尚未在本次 PR 中实跑，待下次发版时确认。
