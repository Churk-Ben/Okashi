# 将 Codex 未恢复的流错误判为失败

- 日期：2026-12-25
- 贡献者：Churk_Ben、Astra、Sol（Codex）
- 关联 PR：[#27](https://github.com/Churk-Ben/Okashi/pull/27)

## 变更

- Codex 事件流正常结束时，只要仍有未恢复的流错误，就交付失败；之前收到的部分正文不能将该轮变为成功，也不作为最终回复保存或通知。
- 保留已知错误的安全提示，未知错误仍使用通用失败提示，不回传原始异常。`error` 后收到带正文的成功 `turn.completed` 时，仍清除临时错误并正常交付回复。

## 兼容性与迁移

- MCP 工具、配置、Provider 接口及 worker 记录字段不变，无需迁移或重写存量记录。
- 仅修正部分正文掩盖未恢复错误的失败判定；无 `error` 时的空正文或缺少终态事件等其他流语义保持原状，也不改变超时或续派策略。

## 验证

- 扩展 `tests/worker.test.js` 已有失败用例：对比有无部分正文时收到已知模型错误并正常 EOF 的结果，验证状态为 `failed`、通知和记录不含部分正文或原始诊断、查询没有最终回复，且安全提示一致。
- 保留已有 `error → 正文 → turn.completed` 恢复成功场景；不新增顶层测试或真实模型调用。
- 在隔离目录用基线 `52f0800` 的构建产物运行扩展后的用例，复现部分正文后的错误在 EOF 时被错误记为 `done`；修复后记为 `failed`，恢复成功的流仍能正常交付。
- Linux、Node.js 24.22.3，同一开发环境使用已安装依赖和隔离替身。日常 `npm run build`、`node --test tests/opencode-worker.test.js tests/worker.test.js`，9/9 通过，合计 5.675 秒。
- 完整 `npm run typecheck`、`npm run build`、`npm test`、`npm run format:check`，20/20 通过，无跳过，合计 16.088 秒。`git diff --check` 通过。
