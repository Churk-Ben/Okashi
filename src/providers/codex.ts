/** Codex 适配：配置快照、SDK 线程选项和单轮事件流。 */

import { Codex, type ThreadOptions } from "@openai/codex-sdk"
import type { WorkerProvider } from "../core/worker-provider.js"

export const codexWorkerProvider: WorkerProvider = {
  snapshot(config) {
    const codex = config.worker_agent.codex
    return {
      model: codex.model,
      sandboxMode: codex.sandbox_mode,
      approvalPolicy: codex.approval_policy,
      skipGitRepoCheck: codex.skip_git_repo_check,
    }
  },

  async run({ directory, threadID, settings, prompt, signal }, onEvent) {
    const codex = new Codex()
    const options: ThreadOptions = {
      workingDirectory: directory,
      skipGitRepoCheck: settings.skipGitRepoCheck,
      sandboxMode: settings.sandboxMode,
      approvalPolicy: settings.approvalPolicy,
      ...(settings.model ? { model: settings.model } : {}),
    }
    const thread = threadID ? codex.resumeThread(threadID, options) : codex.startThread(options)
    const { events } = await thread.runStreamed(prompt, { signal })
    let reply = ""
    for await (const event of events) {
      signal.throwIfAborted()
      onEvent({
        type: "item" in event ? `${event.type} (${event.item.type})` : event.type,
        ...(event.type === "thread.started" ? { threadID: event.thread_id } : {}),
      })
      // 按 SDK run 的规则取最后一个 turn 的最后一条助手消息。
      if (event.type === "turn.started") reply = ""
      if (event.type === "item.completed" && event.item.type === "agent_message") reply = event.item.text
      if (event.type === "turn.failed") throw new Error("Codex 执行失败")
    }
    return reply
  },
}
