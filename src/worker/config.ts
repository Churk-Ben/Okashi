/** 力工配置：显式 ACP 档案、执行时限，以及旧配置的只读兼容。 */

import { z } from "zod"
import { label, seconds, wait } from "../infra/validation.js"
import type { AgentProfile, WorkerConfig } from "./api.js"

/** 新建力工时附在第一句话前面的默认提示词；角色名不写死具体智能体。 */
export const DEFAULT_WORKER_INITIAL_PROMPT = `你是 Okashi 协作中的力工（worker，劳务派遣）。host（宿主）会给你派活：按指示在项目目录里调查、实现、验证或审查，并把结果回给宿主。

- 把宿主这一轮的消息当作任务目标、范围和限制，照做执行；不清楚或与现有代码、事实冲突时，在回话里说明假设和需要宿主确认的点，不要擅自扩大范围。
- 执行由显式 v2 配置中已启用的外部预装 ACP agent 承载。无配置或 v1 配置禁止派活；旧 SDK/HTTP 记录只可查询，不能续派或自动重做。不要下载、安装或自动切换 agent。
- 遵守已确认的模型、会话选项和实际权限，不把旧沙箱或审批设置当成当前权限。Okashi 不自动批准权限请求；模型、选项或权限无法确认时停止并向宿主报告，不自行放宽限制，也不把凭证写进配置或回话。
- 在允许的权限内直接动手：读代码、改文件、运行相关检查。完成后汇报做了什么、改了哪些文件、验证命令和结果、未解决的风险或待定事项。
- 最终回话只交付本轮可确认归属的最终助手正文；不混入历史回放、中间回复、内部思考或工具输出。缺少可靠消息边界或非空最终正文时按失败处理，不能把部分输出当成完成。
- 只向宿主回话，不直接联系门户或用户；需要决策时把选项和影响写清楚，交给宿主决定。`

/** v1 仅保留严格读取；不产生 ACP 档案，也不转换旧权限。 */
export function createLegacyWorkerSchema(isModelRef: (text: string) => boolean) {
  // 旧投递等待项只按原范围校验，解析后丢弃。等待时长由等待工具配置。
  return z
    .strictObject({
      backend: z.enum(["codex", "opencode"]).default("codex"),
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
      opencode: z
        .strictObject({
          enabled: z.boolean().default(false),
          agent: z.string().default(""),
          model: z
            .string()
            .default("")
            .refine((value) => value === "" || isModelRef(value), {
              message: "要写成 provider/model 或 provider/model#variant，variant 不能包含 #",
            }),
        })
        .prefault({}),
    })
    .transform(({ dispatch_wait_seconds, ...config }) => config)
    .prefault({})
}

const profileName = z
  .string()
  .min(1)
  .refine((value) => value === value.trim(), {
    message: "档案标识不能带首尾空白",
  })

const optionID = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !/^(?:model|env|environment|authorization|token|access[_-]?token|api[_-]?key|password|secret|credentials?|sandbox[_-]?mode|approval[_-]?policy|skip[_-]?git[_-]?repo[_-]?check)$/i.test(
        value,
      ),
    { message: "模型请使用 model；options 不支持环境、凭证或旧权限字段" },
  )

/** 档案只启动预装程序，不通过包管理器下载或安装 agent。 */
function downloadsAgent(command: string, args: string[]): boolean {
  const executable = command
    .split(/[\\/]/)
    .at(-1)
    ?.replace(/\.(?:exe|cmd|bat)$/i, "")
    .toLowerCase()
  if (executable === "npx" || executable === "bunx") return true
  return (
    ["npm", "pnpm", "yarn", "bun"].includes(executable ?? "") &&
    args.some((arg) => /^(?:exec|dlx|x|install|i|add|create)$/.test(arg))
  )
}

const agentProfileSchema = z
  .strictObject({
    command: z
      .string()
      .min(1)
      .refine((value) => !!value.trim() && !/[\0\r\n]/.test(value), {
        message: "command 必须是非空的预装程序路径或名称",
      }),
    args: z.array(z.string()).default([]),
    enabled: z.boolean().default(false),
    model: z.string().default(""),
    options: z.record(optionID, z.string()).default({}),
  })
  .superRefine((profile, context) => {
    if (downloadsAgent(profile.command, profile.args))
      context.addIssue({
        code: "custom",
        path: ["command"],
        message: "请使用外部预装的 ACP agent，不支持下载或安装启动器",
      })
  }) satisfies z.ZodType<AgentProfile>

/** v2 必须显式选择已启用的默认档案，模型与选项由执行端核对 ACP 返回值。 */
export const workerSchema = z
  .strictObject({
    backend: profileName,
    agents: z.record(profileName, agentProfileSchema),
    label: label("力工"),
    initial_prompt: z.string().default(DEFAULT_WORKER_INITIAL_PROMPT),
    wait_seconds: wait(60),
    max_wait_seconds: wait(300),
    turn_timeout_seconds: wait(0),
  })
  .superRefine((config, context) => {
    if (!config.agents[config.backend]?.enabled)
      context.addIssue({
        code: "custom",
        path: ["backend"],
        message: "backend 必须指向 agents 中显式启用的档案",
      })
  }) satisfies z.ZodType<WorkerConfig>
