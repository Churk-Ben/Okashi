/** Codex 力工 Provider：配置快照、线程选项和单轮事件流。 */

import { Codex, type ThreadOptions } from "@openai/codex-sdk"
import type { Config } from "./config.js"
import type { WorkerSettings } from "./store.js"

interface WorkerRunInput {
  directory: string
  threadID?: string
  settings: WorkerSettings
  prompt: string
  signal: AbortSignal
}

/** 只向轮次管理方交付事件类型和线程 ID，不携带命令、输出或原始异常。 */
interface WorkerEvent {
  type: string
  threadID?: string
}

export const codexWorkerProvider = {
  /** 创建力工时保存快照；旧记录缺少快照时按当前配置执行。 */
  snapshot(config: Config): WorkerSettings {
    const codex = config.worker_agent.codex
    return {
      model: codex.model,
      sandboxMode: codex.sandbox_mode,
      approvalPolicy: codex.approval_policy,
      skipGitRepoCheck: codex.skip_git_repo_check,
    }
  },

  async run(
    { directory, threadID, settings, prompt, signal }: WorkerRunInput,
    onEvent: (event: WorkerEvent) => void,
  ): Promise<string> {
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
