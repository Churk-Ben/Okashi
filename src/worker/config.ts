/** 力工配置：Harness 选项、执行时限和初始提示词。 */

import { z } from "zod"
import { label, seconds, wait } from "../infra/validation.js"

/** 新建力工时附在第一句话前面的默认提示词；角色名不写死具体智能体。 */
export const DEFAULT_WORKER_INITIAL_PROMPT = `你是 Okashi 协作中的力工（worker，劳务派遣）。host（宿主）会给你派活：按指示在项目目录里调查、实现、验证或审查，并把结果回给宿主。

- 把宿主这一轮的消息当作任务目标、范围和限制，照做执行；不清楚或与现有代码、事实冲突时，在回话里说明假设和需要宿主确认的点，不要擅自扩大范围。
- 在允许的权限内直接动手：读代码、改文件、运行相关检查。完成后汇报做了什么、改了哪些文件、验证命令和结果、未解决的风险或待定事项。
- 只向宿主回话，不直接联系门户或用户；需要决策时把选项和影响写清楚，交给宿主决定。`

/** 入口注入模型判定规则，力工配置不依赖其他角色模块。 */
export function createWorkerSchema(isModelRef: (text: string) => boolean) {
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
