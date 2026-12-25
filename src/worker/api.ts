/** 力工 Provider 的内部契约：连接轮次管理与 Harness 适配。 */

import type { z } from "zod"
import type { createWorkerSchema } from "./config.js"

export type WorkerConfig = z.infer<ReturnType<typeof createWorkerSchema>>

export type WorkerHarness = "codex" | "opencode"

/** 创建力工时保存权限设置，续派沿用。 */
export interface WorkerSettings {
  model: string
  sandboxMode: "read-only" | "workspace-write" | "danger-full-access"
  approvalPolicy: "untrusted" | "on-failure" | "on-request" | "never"
  skipGitRepoCheck: boolean
}

export interface OpenCodeWorkerSettings {
  agent: string
  model: string
}

export interface WorkerRunInput<S> {
  directory: string
  /** Provider 的原生会话，不是派活宿主会话。 */
  sessionID?: string
  /** 仅供检查会话归属，不能交给模型。 */
  hostSessionID?: string
  settings: S
  prompt: string
  signal: AbortSignal
}

/** 只向轮次管理方交付事件类型和线程 ID，不携带命令、输出或原始异常。 */
export interface WorkerEvent {
  type: string
  sessionID?: string
}

/** 首次原生会话身份须等待持久化；其余进度事件同步处理。 */
export type WorkerEventHandler = (event: WorkerEvent) => void | Promise<void>

export interface WorkerProvider<S> {
  /** 创建力工时保存快照；旧记录缺少快照时按当前配置执行。 */
  snapshot(config: WorkerConfig, model?: string): S
  run(input: WorkerRunInput<S>, onEvent: WorkerEventHandler): Promise<string>
}

/** 仅接受 Provider 预设的安全提示；不得传入原始异常、命令或凭证。 */
export class WorkerProviderError extends Error {
  override name = "WorkerProviderError"

  constructor(
    message: string,
    readonly cleanupUnconfirmed = false,
  ) {
    super(message)
  }
}
