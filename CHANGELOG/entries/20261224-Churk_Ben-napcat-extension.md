# 添加无窗口运行 NapCat 的 Miyu 扩展包

| 日期 | 贡献者 | 关联 PR |
| --- | --- | --- |
| 2026-12-24 | Churk_Ben | 待创建 |

## 变更

`napcat/` 是一个 Miyu 扩展包，用无窗口方式拉起 NapCat（QQ 协议端）的 dist，不再依赖 NapCatQQ Desktop 的窗口进程。

- `package.toml` 声明设置项 `dir`（napcat-shell dist 目录）、`runtime`（QQ 运行时目录）、`workdir`（配置与日志目录）、`account`、`password`、`node`、`auto_start`，并提供 `napcat_status`、`napcat_start`、`napcat_stop`、`napcat_restart` 四个工具和 `miyu napcat <status|start|stop|restart|serve>` 命令。
- `bin/miyu-napcat` 通过 `CREATE_NO_WINDOW` 启动子进程；路径、账号和密码都从 Miyu 设置读取，不依赖 `NAPCAT_QUICK_*` 用户环境变量。
- 进程状态、pid 文件和日志放在本包的状态目录（`MIYU_STATE_DIR`）中。

## 兼容性与迁移

不修改既有用户配置：设置项首次使用时由用户/安装流程填写。旧的无窗口探测任务和临时任务已删除，其余用户会话不受影响。

## 验证

- `miyu pkg install E:\okashi\napcat --yes` 安装成功，扩展出现在 `~/.miyu/opt/napcat`，`[napcat]` 配置写入 `~/.miyu/etc/config.toml`。
- 重启 Miyu 后扩展随核心启动并拉起 NapCat，`miyu-im` 日志出现 `napcat connected bot=3806733103`，QQ 私聊消息经由该连接正常收发。
- 运行中的协议端是 `node.exe` 直接在无窗口状态跑 `E:\okashi\.okashi\NapCatQQ\packages\napcat-shell\dist\napcat.mjs -q 3806733103`，监听 6099，没有 NapCatQQ Desktop 进程。
