/** 仅接受本地配置中已启用的档案；模型和选项使用 ACP 返回的标识。 */
export interface AgentProfile {
  command: string
  args: string[]
  enabled: boolean
  model: string
  options: Record<string, string>
}

/** 缺少 agents 的旧配置仅用于查询和等待。 */
export interface WorkerConfig {
  backend?: string
  agents?: Record<string, AgentProfile>
  label: string
  initial_prompt: string
  wait_seconds: number
  max_wait_seconds: number
  turn_timeout_seconds: number
}

export interface ExecutionInput {
  directory: string
  profile: AgentProfile
  sessionID?: string
  effective?: Record<string, string>
  prompt: string
  signal: AbortSignal
  /** 新会话先保存 ID；投递前再次保存经核对的实际设置。 */
  onSession(sessionID: string, effective?: Record<string, string>): Promise<void>
  onProgress(event: string): void
}

export interface WorkerExecutor {
  run(input: ExecutionInput): Promise<string>
}

/** 只能使用预设的安全诊断；无法确认原执行停止时须阻断续派。 */
export class WorkerExecutionError extends Error {
  override name = "WorkerExecutionError"

  constructor(
    message: string,
    readonly cleanupUnconfirmed = false,
  ) {
    super(message)
  }
}
