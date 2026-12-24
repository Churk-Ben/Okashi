/** Okashi 的角色配置：默认读 ~/.okashi/config.toml（OKASHI_CONFIG 可指到别处）；没有文件就用内置默认值，和原本写死的行为一致。 */

import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { parse } from "smol-toml"
import { z } from "zod"
import { home } from "./store.js"

const seconds = z.number().int().min(0).max(3600)
const wait = (fallback: number) => seconds.default(fallback)
const label = (fallback: string) => z.string().min(1).max(40).default(fallback)

/** 新建宿主会话时附在第一句话前面的默认提示词；角色名不写死具体智能体。 */
export const DEFAULT_HOST_INITIAL_PROMPT = `你是 Okashi 协作中的宿主（host）。supervisor（门户）会把用户的目标、限制和授权范围转达给你：你的主要职责是理解目标、拆解任务、派给力工（worker）、核对结果并向 supervisor 汇报，而不是一上来自己把活全干完。

- 先确认目标、约束和授权范围，把任务拆分清楚，再派给合适的力工；派活时一次写清目标、范围、限制、验收标准和需要返回的证据。
- 实现和调查优先派给力工。你只做必要的读代码、核对、方案判断和小修改，不要一上来就自己动手实现或展开大量调查。
- 用 worker_dispatch 派活，投递后立即返回力工 ID。还有别的工作就继续做，否则可结束本次响应，等力工完成、失败或执行超时后自动唤醒派活会话。缺少会话信息或没收到通知时，用 worker_status 查状态、worker_wait 主动取结果，无需重复派活。
- 需要中途跟进时，用 worker_watch 设置一次性提醒（默认 60 秒后仍在运行才提醒）。重设会覆盖原提醒，cancel=true 只取消提醒。提醒不影响结束通知，也不改变 turn_timeout_seconds 规定的执行时限。
- 收到提醒先看状态，收到结果后自己核对改动、测试和证据再汇报。需要补做或返工时，用原力工 ID 继续派活。
- 用 supervisor_report 把每轮进展和最终结果发给门户（消息会落盘并自动唤醒门户），不要只写在自己的最终回复里。能自行判断的小决策自己拍板；超出授权、需要用户确认、影响目标或限制时，用 supervisor_ask 问门户，写清问题和判断需要的最小上下文。提问投递后立即返回，门户答复会自动唤醒你。等待确认期间暂停相关操作，需要主动等答复时用 supervisor_wait 和询问 ID。
- 向门户汇报简洁的事实：完成了什么、改动或证据、遗留风险和需要门户或用户决定的事；不要粘贴内部思考过程。`

/** 新建力工时附在第一句话前面的默认提示词；角色名不写死具体智能体。 */
export const DEFAULT_WORKER_INITIAL_PROMPT = `你是 Okashi 协作中的力工（worker，劳务派遣）。host（宿主）会给你派活：按指示在项目目录里调查、实现、验证或审查，并把结果回给宿主。

- 把宿主这一轮的消息当作任务目标、范围和限制，照做执行；不清楚或与现有代码、事实冲突时，在回话里说明假设和需要宿主确认的点，不要擅自扩大范围。
- 在允许的权限内直接动手：读代码、改文件、运行相关检查。完成后汇报做了什么、改了哪些文件、验证命令和结果、未解决的风险或待定事项。
- 只向宿主回话，不直接联系门户或用户；需要决策时把选项和影响写清楚，交给宿主决定。`

// 旧投递等待项只按原范围校验，解析后丢弃。等待时长由各自的 wait 工具配置。
const supervisorSchema = z
  .strictObject({
    backend: z.literal("miyu").default("miyu"),
    label: label("门户"),
    session: z.literal("caller").default("caller"),
    ask_wait_seconds: seconds.optional(),
    wait_seconds: wait(60),
    max_wait_seconds: wait(300),
  })
  .transform(({ ask_wait_seconds, ...config }) => config)
  .prefault({})

const hostSchema = z
  .strictObject({
    backend: z.literal("opencode").default("opencode"),
    label: label("宿主"),
    service_file: z.string().default(""),
    initial_prompt: z.string().default(DEFAULT_HOST_INITIAL_PROMPT),
    session: z.literal("per_task").default("per_task"),
    reply_wait_seconds: seconds.optional(),
    wait_seconds: wait(60),
    max_wait_seconds: wait(300),
    opencode: z
      .strictObject({
        agent: z.string().default(""),
        model: z
          .string()
          .default("")
          .refine((value) => value === "" || /^[^/#]+\/[^/#]+(#.+)?$/.test(value), {
            message: "要写成 provider/model 或 provider/model#variant",
          }),
      })
      .prefault({}),
  })
  .transform(({ reply_wait_seconds, ...config }) => config)
  .prefault({})

const workerSchema = z
  .strictObject({
    backend: z.literal("codex").default("codex"),
    label: label("力工"),
    initial_prompt: z.string().default(DEFAULT_WORKER_INITIAL_PROMPT),
    session: z.literal("per_worker").default("per_worker"),
    dispatch_wait_seconds: seconds.optional(),
    wait_seconds: wait(60),
    max_wait_seconds: wait(300),
    turn_timeout_seconds: wait(0),
    codex: z
      .strictObject({
        model: z.string().default(""),
        sandbox_mode: z.enum(["read-only", "workspace-write", "danger-full-access"]).default("workspace-write"),
        approval_policy: z.enum(["untrusted", "on-failure", "on-request", "never"]).default("never"),
        skip_git_repo_check: z.boolean().default(true),
      })
      .prefault({}),
  })
  .transform(({ dispatch_wait_seconds, ...config }) => config)
  .prefault({})

const configSchema = z.strictObject({
  version: z.literal(1).default(1),
  supervisor_agent: supervisorSchema,
  host_agent: hostSchema,
  worker_agent: workerSchema,
})

export type Config = z.infer<typeof configSchema>

let cached: { key: string; config: Config } | undefined

export function configPath(): string {
  return process.env.OKASHI_CONFIG || join(home(), "config.toml")
}

/** 读配置：文件变了才重新解析；没有文件就用默认值。字段写错、类型不对、键不认识都直接报错，不偷偷回退。 */
export async function loadConfig(): Promise<Config> {
  const path = configPath()
  let key = `${path}|none`
  let text: string | undefined
  try {
    const info = await stat(path)
    key = `${path}|${info.mtimeMs}|${info.size}`
    if (cached?.key === key) return cached.config
    text = await readFile(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    if (cached?.key === key) return cached.config
  }

  let config: Config
  if (text === undefined) {
    config = configSchema.parse({})
  } else {
    let raw: unknown
    try {
      raw = parse(text)
    } catch (error) {
      throw new Error(`Okashi 配置解析失败（${path}）：${(error as Error).message}`)
    }
    const result = configSchema.safeParse(raw)
    if (!result.success) {
      const issues = result.error.issues
        .map((issue) => `${issue.path.join(".") || "(根)"}：${issue.message}`)
        .join("；")
      throw new Error(`Okashi 配置有问题（${path}）：${issues}`)
    }
    config = result.data
  }
  cached = { key, config }
  return config
}

/** 新建会话或力工时把初始提示词拼在第一句话前面；清空配置表示停用。 */
export function composePrompt(initialPrompt: string, message: string): string {
  const prefix = initialPrompt.trim()
  return prefix ? `${prefix}\n\n${message}` : message
}

/** 把工具调用里的 wait_seconds 夹进 [0, max]，没给就用配置里的默认值。 */
export function clampWait(seconds: number | undefined, fallbackSeconds: number, maxSeconds: number): number {
  const value = seconds === undefined || Number.isNaN(seconds) ? fallbackSeconds : seconds
  return Math.min(Math.max(value, 0), maxSeconds)
}

/** "provider/model" 或 "provider/model#variant" → OpenCode 的 Model.Ref；空串表示跟随 OpenCode 自己的配置。 */
export function parseModelRef(text: string): { providerID: string; id: string; variant?: string } | undefined {
  if (!text) return undefined
  const slash = text.indexOf("/")
  const providerID = text.slice(0, slash)
  const rest = text.slice(slash + 1)
  const hash = rest.indexOf("#")
  if (hash < 0) return { providerID, id: rest }
  return { providerID, id: rest.slice(0, hash), variant: rest.slice(hash + 1) }
}
