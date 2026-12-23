# 明确 Okashi 的项目定位与开发约定

| 日期 | 贡献者 | 关联 PR |
| --- | --- | --- |
| 2026-12-23 | Churk_Ben | 待创建 |

## 变更

[项目定位](../../README.md) 说明用户通过 Miyu 或 OpenCode 跟进同一任务的目标工作流。[开发约定](../../AGENTS.md) 明确协作边界、提交规范、测试取舍与验收记录要求。

## 兼容性与迁移

首次建立项目文档，未引入运行代码、依赖或配置，无需迁移。

## 验证

- PowerShell 使用 `Test-Path -LiteralPath` 检查全部 Markdown 相对链接，目标均存在。
- `git diff --cached --check` 通过。仅涉及文档，未运行程序测试。
