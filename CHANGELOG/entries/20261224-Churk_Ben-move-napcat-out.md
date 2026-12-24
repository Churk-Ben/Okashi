# 把 NapCat 扩展包迁出到独立仓库

| 日期 | 贡献者 | 关联 PR |
| --- | --- | --- |
| 2026-12-24 | Churk_Ben | 待创建 |

## 变更

- `napcat/`（`package.toml`、`bin/miyu-napcat`、`bin/miyu_ext.py`）整体挪到独立仓库 [Churk-Ben/miyu-im-napcat-qq](https://github.com/Churk-Ben/miyu-im-napcat-qq)，本仓库不再包含它。
- README 的目录说明删掉 `napcat/` 一行。

## 兼容性与迁移

- 扩展包的安装位置和设置项都没变；只是源码仓库换了地方，以后改 NapCat 扩展去新仓库改。
- 发布包本来就不含 `napcat/`，npm 包内容不受影响。

## 验证

- `E:\okashi\napcat` 已不存在，仓库内除变更记录外没有别的 `napcat` 引用。
