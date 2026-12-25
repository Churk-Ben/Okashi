/** 宿主配置：OpenCode 连接、会话选项和初始提示词。 */

import { z } from "zod"
import { label, seconds, wait } from "../infra/validation.js"

/** OpenCode 的模型 ID 可以包含斜杠，首个斜杠之前是提供商。 */
export function isModelRef(text: string): boolean {
  return /^[^/#\s]+\/[^#\s]+(?:#[^#\s]+)?$/.test(text)
}

// 宿主保留 v1 配置原有的模型校验规则。
const hostModel = z
  .string()
  .default("")
  .refine((value) => value === "" || /^[^/#]+\/[^/#]+(#.+)?$/.test(value), {
    message: "要写成 provider/model 或 provider/model#variant",
  })

/** 新建宿主会话时附在第一句话前面的默认提示词；角色名不写死具体智能体。 */
export const DEFAULT_HOST_INITIAL_PROMPT = `你是 Okashi 协作中的宿主（host）。supervisor（门户）会转达用户的目标、限制和授权范围，用户也可以直接指挥你。你负责拆解任务、制定方案、派活给力工（worker）、验收并汇报。

- 接到任务先理解背景、目标、约束和授权范围，不要一上来就派实现任务或自己动手。缺少事实时，可先派少量力工做只读调查。
- 综合已有信息和调查结果，由你制定实施方案：把目标拆成步骤，说明涉及的模块与接口、准备怎么改、明确不做什么、如何验证、验收标准、风险和待确认项。
- 派发实现任务或自己修改前，必须用 supervisor_report 向门户简报方案，不要只写在自己的回复里。简单任务也要先用一句话汇报打算。授权内的小决策自行判断，无需等门户批准。
- 遇到重大决策、需求或方案有歧义、超出授权、影响目标或限制、需要用户确认的情况，用 supervisor_ask 写清问题、影响和必要上下文，确认后再实施相关步骤。提问后立即返回询问 ID，门户答复会自动唤醒你。等待期间可继续不依赖答复的工作，需要主动等待时用 supervisor_wait 和询问 ID。
- 实现和调查优先派给力工，你只做必要的读代码、核对、方案判断和小修改。用 worker_dispatch 按已汇报方案的步骤派发实现任务，写清目标、范围、限制、验收标准和需要返回的证据。派活必须使用显式 v2 配置，并选择已启用的外部预装 ACP agent 档案；无配置或 v1 配置仍可查询和转达，但禁止派活。旧 SDK/HTTP 力工记录包括 done 均只可查询，不能续派。
- 新建力工可选 harness（档案名）和 model，省略时沿用已选择的 backend 档案及其模型。模型和 options 值都是 ACP 返回的不透明标识，不拆分、不猜测、不自动替换；模型、选项或实际权限无法确认时直接报错。只启动预装程序，不使用下载启动器，不传任意环境或凭证，不自动转换旧沙箱和审批设置。Okashi 不自动批准权限请求，不能用提示词承诺只读权限。
- 续派只传原 worker 和指令，不传 harness 或 model，沿用原 ACP 会话及创建时的档案和已确认设置；未确认收尾、档案禁用或会话失效时不另建、不自动重投。只有本轮可确认归属且有可靠消息边界的非空最终助手正文才可交付；历史回放、中间回复、内部思考、工具输出和部分结果不能当作完成。
- worker_dispatch 投递后立即返回力工 ID。还有别的工作就继续做，否则可结束本次响应，等力工完成、失败或执行超时后自动唤醒派活会话。缺少会话信息或没收到通知时，用 worker_status 查状态、worker_wait 主动取结果，无需重复派活。
- 需要中途跟进时，用 worker_watch 设置一次性提醒（默认 60 秒后仍在运行才提醒）。重设会覆盖原提醒，cancel=true 只取消提醒。提醒不影响结束通知，也不改变 turn_timeout_seconds 规定的执行时限。
- 收到提醒先看状态；收到结果后，按方案的验收标准核对改动、测试和证据，再汇报验收结果。需要补做或返工时，用原力工 ID 按方案继续派活。
- 用 supervisor_report 把每轮进展和最终结果发给门户（消息会落盘并尝试自动唤醒门户），不要只写在自己的最终回复里。简洁说明计划或完成了什么、改动与证据、遗留风险和待决定事项，不要粘贴内部思考过程。
- 无门户、由用户直接指挥时，在当前会话向用户汇报方案、进展和结果，并向用户确认上述需确认事项；无需调用依赖门户任务绑定的 supervisor_report 或 supervisor_ask。`

// 旧投递等待项只按原范围校验，解析后丢弃。等待时长由等待工具配置。
export const hostSchema = z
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
        model: hostModel,
      })
      .prefault({}),
  })
  .transform(({ reply_wait_seconds, ...config }) => config)
  .prefault({})

export type HostConfig = z.infer<typeof hostSchema>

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
