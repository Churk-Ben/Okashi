/** 力工 Provider 的内部契约：连接轮次管理与 Harness 适配。 */

import type { Config } from "./config.js"
import type { WorkerSettings } from "./store.js"

export interface WorkerRunInput {
  directory: string
  threadID?: string
  settings: WorkerSettings
  prompt: string
  signal: AbortSignal
}

/** 只向轮次管理方交付事件类型和线程 ID，不携带命令、输出或原始异常。 */
export interface WorkerEvent {
  type: string
  threadID?: string
}

export interface WorkerProvider {
  /** 创建力工时保存快照；旧记录缺少快照时按当前配置执行。 */
  snapshot(config: Config): WorkerSettings
  run(input: WorkerRunInput, onEvent: (event: WorkerEvent) => void): Promise<string>
}
