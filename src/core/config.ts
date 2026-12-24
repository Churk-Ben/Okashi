/** Okashi 的角色配置：默认读 ~/.okashi/config.toml（OKASHI_CONFIG 可指到别处）；没有文件就用内置默认值，和原本写死的行为一致。 */

import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { parse } from "smol-toml"
import { z } from "zod"
import { home } from "./store.js"

const wait = (fallback: number) => z.number().int().min(0).max(3600).default(fallback)
const label = (fallback: string) => z.string().min(1).max(40).default(fallback)

const supervisorSchema = z
  .strictObject({
    backend: z.literal("miyu").default("miyu"),
    label: label("门户"),
    session: z.literal("caller").default("caller"),
    ask_wait_seconds: wait(60),
    wait_seconds: wait(60),
    max_wait_seconds: wait(300),
  })
  .prefault({})

const hostSchema = z
  .strictObject({
    backend: z.literal("opencode").default("opencode"),
    label: label("宿主"),
    service_file: z.string().default(""),
    session: z.literal("per_task").default("per_task"),
    reply_wait_seconds: wait(20),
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
  .prefault({})

const workerSchema = z
  .strictObject({
    backend: z.literal("codex").default("codex"),
    label: label("力工"),
    session: z.literal("per_worker").default("per_worker"),
    dispatch_wait_seconds: wait(20),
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
