# 让未答询问优先返回，取消只结束当次等待

- 日期：2026-12-25
- 贡献者：Churk_Ben、Astra、Sol（Codex）
- 关联 PR：[#35](https://github.com/Churk-Ben/Okashi/pull/35)

## 变更与兼容性

- `okashi_wait` 先查本轮未答询问，再取已保存的回话，零等待也可查看。门户 stdio 输入结束时关闭 MCP 连接，取消仍在进行的等待。
- 三个等待工具接收 MCP 请求取消信号，从调用开始计算剩余等待时间。OpenCode 长轮询与消息正文读取均可中止。取消和超时不停止原生任务或力工，不改变询问的答复状态。
- 工具参数及存储格式不变，无须迁移。本阶段仍使用单一等待时间标记，尚不能独立表示同轮的多个等待者。

## 验证

- Linux、Node.js 24.22.3，使用隔离目录及替身，未调用真实模型。扩展既有桥接用例，验证进度后零等待可见询问、阻塞 HTTP 时取消 MCP 请求能撤销登记，以及继续等待和跨轮写回保护。
- 独立 SDK 内存传输验证 `worker_wait` 和 `supervisor_wait` 的服务端处理函数结束且记录不变；HTTP 替身只返回部分正文，确认读取受剩余期限约束，原任务保留。
- 日常 `npm run build`、`node --test tests/bridge.test.js tests/worker.test.js`：11/11 通过，13.943 秒。完整 `npm run typecheck`、`npm run build`、`npm test`、`npm run format:check`：20/20 通过，无跳过，19.023 秒。
