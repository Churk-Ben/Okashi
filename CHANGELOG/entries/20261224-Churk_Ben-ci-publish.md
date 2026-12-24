# 用 GitHub Actions 可信发布到 npm

| 日期 | 贡献者 | 关联 PR |
| --- | --- | --- |
| 2026-12-24 | Churk_Ben | #1 |

## 变更

`@churk_ben/okashi` 的发包改由 CI 做，本地不再手动 `npm publish`。

- 新增 `.github/workflows/publish.yml`：推 `v*` 标签时触发，用 GitHub OIDC 可信发布（`id-token: write`），带 `--provenance`，不带任何 token secret。
- 发布前检查标签 `vX.Y.Z` 与 `package.json` 的版本一致，再跑 `pnpm build`、`pnpm test` 和 `npm publish --access public`。

## 兼容性与迁移

- 首次启用前要在 npmjs.com 的包设置里登记 Trusted Publisher：GitHub Actions、仓库 `Churk-Ben/Okashi`、工作流文件名 `publish.yml`。
- 以后发版只需在 `main` 上打 `v<版本>` 标签并推送；`package.json` 的 `version` 要先改好。
- 本地 `E:\okashi\.env` 里的 `NPM_TOKEN` 不再需要。

## 验证

- 首次打 `v0.1.1` 标签时 `pnpm test` 因缺少 `dist/` 一直等待，取消后在工作流里补上 `pnpm build` 再试。
