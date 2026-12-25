/** Codex 适配：配置快照、SDK 线程选项和单轮事件流。 */

import type { ThreadOptions } from "@openai/codex-sdk"
import type { WorkerSettings } from "../core/store.js"
import { WorkerProviderError, type WorkerProvider } from "../core/worker-provider.js"

// SDK 缺失不妨碍加载其他 Harness；派到 Codex 时再报告安全提示。
const sdk = await import("@openai/codex-sdk").catch(() => undefined)

function unavailableModel(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const detail = "error" in error ? error.error : error
  return (
    !!detail &&
    typeof detail === "object" &&
    "code" in detail &&
    ["model_not_found", "model_not_supported", "unsupported_model"].some((code) => code === detail.code)
  )
}

/** 仅识别 SDK 的已知安装错误、原生进程错误和明确的模型错误码。 */
function safeFailure(error: unknown): WorkerProviderError | undefined {
  if (error instanceof WorkerProviderError) return error
  const text =
    error && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message : ""
  const spawnFailure =
    error &&
    typeof error === "object" &&
    "code" in error &&
    ["ENOENT", "EACCES", "ENOEXEC"].some((code) => code === error.code) &&
    "syscall" in error &&
    typeof error.syscall === "string" &&
    error.syscall.startsWith("spawn")
  if (
    spawnFailure ||
    /^(?:Unable to locate Codex CLI binaries\b|Unsupported platform:|Unsupported target triple:)/.test(text)
  )
    return new WorkerProviderError("Codex 可执行程序不可用，请检查安装与平台支持")
  let detail: unknown
  try {
    detail = JSON.parse(text)
  } catch {
    // 非结构化错误没有足够依据判断模型是否可用。
  }
  if (unavailableModel(error) || unavailableModel(detail))
    return new WorkerProviderError("Codex 模型不可用，请核对模型名称与访问权限")
  return undefined
}

export const codexWorkerProvider: WorkerProvider<WorkerSettings> = {
  snapshot(config, model) {
    const codex = config.worker_agent.codex
    return {
      model: model ?? codex.model,
      sandboxMode: codex.sandbox_mode,
      approvalPolicy: codex.approval_policy,
      skipGitRepoCheck: codex.skip_git_repo_check,
    }
  },

  async run({ directory, sessionID, settings, prompt, signal }, onEvent) {
    if (!sdk) throw new WorkerProviderError("Codex SDK 不可用，请检查安装")
    let streamFailure: Error | undefined
    let turnFailure: Error | undefined
    let ended = false
    try {
      const codex = new sdk.Codex()
      const options: ThreadOptions = {
        workingDirectory: directory,
        skipGitRepoCheck: settings.skipGitRepoCheck,
        sandboxMode: settings.sandboxMode,
        approvalPolicy: settings.approvalPolicy,
        ...(settings.model ? { model: settings.model } : {}),
      }
      const thread = sessionID ? codex.resumeThread(sessionID, options) : codex.startThread(options)
      const { events } = await thread.runStreamed(prompt, { signal })
      let reply = ""
      for await (const event of events) {
        signal.throwIfAborted()
        const checkpoint = onEvent({
          type: "item" in event ? `${event.type} (${event.item.type})` : event.type,
          ...(event.type === "thread.started" ? { sessionID: event.thread_id } : {}),
        })
        if (checkpoint) await checkpoint
        // 按 SDK run 的规则取最后一个 turn 的最后一条助手消息。
        if (event.type === "turn.started") reply = ""
        if (event.type === "item.completed" && event.item.type === "agent_message") reply = event.item.text
        // error 后仍可能恢复；只有带正文的成功终态才能清除临时错误。
        if (event.type === "error") streamFailure = safeFailure(event) ?? streamFailure ?? new Error("Codex 执行失败")
        // 原生失败后继续消费到 EOF，让 SDK 完成退出处理，再允许轮次管理判断收尾。
        if (event.type === "turn.failed")
          turnFailure = safeFailure(event.error) ?? streamFailure ?? new Error("Codex 执行失败")
        if (event.type === "turn.completed" && reply.trim()) streamFailure = undefined
      }
      ended = true
      if (turnFailure) throw turnFailure
      if (streamFailure) throw streamFailure
      return reply
    } catch (error) {
      const safe = safeFailure(error) ?? turnFailure ?? streamFailure
      // SDK 未提供结构化退出回执；正常 EOF 以外的异常不能猜测为已停止。
      throw new WorkerProviderError(
        safe?.message ?? "Codex 执行失败，请核实执行结果",
        !ended || (safe instanceof WorkerProviderError && safe.cleanupUnconfirmed),
      )
    }
  },
}
