/** 给 host（宿主，OpenCode）用的 MCP 服务（stdio）：管理力工，有事还能问 supervisor。 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import type { createQuestions, AskResult } from "./questions.js"
import type { createReporter } from "./reports.js"
import { workerResumeBlocker, type Worker } from "./store.js"
import type { createAssignments, DispatchResult } from "./assignments.js"

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean }

function text(value: string): ToolResult {
  return { content: [{ type: "text", text: value }] }
}

function failure(error: unknown): ToolResult {
  return { content: [{ type: "text", text: `出错了：${(error as Error).message}` }], isError: true }
}

function harnessDetails(worker: Worker) {
  const harness = worker.harness === undefined ? "codex" : worker.harness
  return {
    harness,
    model: worker.settings?.model || (worker.settings ? "（未指定，随原生默认）" : "（未记录）"),
    session:
      (harness === "opencode" ? worker.workerSessionID : harness === "codex" ? worker.threadID : undefined) ??
      "（尚未取得）",
  }
}

function render(result: DispatchResult, label: string, watch?: "set" | "cancel"): string {
  const { worker, reply } = result
  const { harness, model, session } = harnessDetails(worker)
  const head = `力工 ${worker.id}《${worker.title}》，目录 ${worker.directory}，Harness ${harness}，模型 ${model}，原生会话 ${session}，状态 ${worker.status}。`
  if (!result.stillRunning) {
    if (worker.status === "failed")
      throw new Error(
        `${head}失败原因：${worker.error ?? "未知错误"}\n${workerResumeBlocker(worker) ?? "本轮收尾已确认，请先核实已有执行结果再续派"}`,
      )
    return `${head}\n${label} 的回话：\n${reply ?? "（没有回话）"}`
  }
  if (watch === "cancel") return `${head}\n已取消本轮提醒，力工继续执行，完成、失败或执行超时后仍会通知派活会话。`
  if (watch === "set") return `${head}\n已设置一次性提醒，到时仍在运行才提醒。完成、失败或执行超时后仍会通知派活会话。`
  const wake = worker.opencodeSession
    ? "派活会话可结束本次响应，完成、失败或执行超时后会自动唤醒。需要中途提醒可用 worker_watch。"
    : "本轮缺少派活会话，无法自动唤醒或设置提醒。"
  return `${head}\n${label}还在执行。${wake}可用 worker_status 查状态、worker_wait 主动取结果。`
}

export function registerHostTools(
  server: McpServer,
  handlers: {
    assignments: ReturnType<typeof createAssignments>
    questions: ReturnType<typeof createQuestions>
    reportToSupervisor: ReturnType<typeof createReporter>
    workerLabel: () => Promise<string>
    supervisorLabel: () => Promise<string>
  },
) {
  const { dispatch, recentWorkers, viewWorker, waitWorker, watchWorker } = handlers.assignments
  const { askSupervisor, waitAnswer } = handlers.questions
  const { reportToSupervisor, workerLabel, supervisorLabel } = handlers
  server.registerTool(
    "worker_dispatch",
    {
      title: "派活给 worker",
      description:
        "派 worker 在 directory 中调查、实现、验证或审查；默认使用配置中的 Harness 与模型（初始为 Codex），Codex 沙箱和审批由配置决定。OpenCode 沿用原生权限，不受 Codex 沙箱或审批设置约束，只读 Codex 的限制不能跨 Harness 沿用。可先派只读调查，实现按已汇报方案的步骤派发。" +
        "新力工必填 directory，可选 harness、model；OpenCode 须先启用。续派只带 worker ID 和指令，不传 harness 或 model，沿用原会话和快照，OpenCode 禁用后不能续派。投递后立即返回 ID，可结束本次响应。" +
        "收尾未确认、旧失败未记录收尾状态或缺少原生会话 ID 时只可查询，不可续派；先核实原会话与已有执行结果，再新建力工，不自动重做。" +
        "完成、失败或执行超时后自动唤醒派活会话；中途提醒用 worker_watch，缺少会话或未收到通知用 worker_wait 或 worker_status。取回结果后由宿主按方案验收并汇报。",
      inputSchema: {
        prompt: z
          .string()
          .describe("调查写清问题、只读范围和所需证据；实施写清方案步骤、目标、范围、限制、验收标准和所需证据"),
        directory: z.string().optional().describe("新力工必填：worker 干活的项目目录"),
        worker: z.string().optional().describe("已有力工的 ID；不填就新开一个"),
        title: z.string().optional().describe("新力工的标题；不填从第一句话截"),
        harness: z.enum(["codex", "opencode"]).optional().describe("仅新建时选择；省略沿用 worker_agent.backend"),
        model: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("仅新建时覆盖模型；Codex 用原生名称，OpenCode 用 provider/model[#variant]"),
      },
    },
    async ({ prompt, directory, worker, title, harness, model }, extra) => {
      try {
        const result = await dispatch({
          prompt,
          directory,
          worker,
          title,
          harness,
          model,
          hostSessionID: hostSessionOf(extra),
        })
        return text(render(result, await workerLabel()))
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "worker_watch",
    {
      title: "设置或取消力工提醒",
      description:
        "只限本轮派活的 OpenCode 会话在同一 host-mcp 进程内设置。到时仍在运行才提醒一次，重设覆盖原提醒。" +
        "取消提醒不停止执行，也不影响完成、失败或执行超时后的自动通知。提醒不改变 turn_timeout_seconds 执行时限。" +
        "本轮已结束就直接返回结果或失败原因（含执行超时）。缺少会话或无法登记时用 worker_wait 或 worker_status。",
      inputSchema: {
        worker: z.string().describe("力工 ID"),
        after_seconds: z.number().int().min(1).max(86400).optional().describe("多少秒后提醒，默认 60，整数 1 到 86400"),
        cancel: z.boolean().optional().describe("设为 true 只取消本轮提醒，不能与 after_seconds 同传"),
      },
    },
    async ({ worker, after_seconds, cancel }, extra) => {
      try {
        const result = await watchWorker({
          worker,
          hostSessionID: hostSessionOf(extra),
          afterSeconds: after_seconds,
          cancel,
        })
        return text(render(result, await workerLabel(), cancel ? "cancel" : "set"))
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "worker_wait",
    {
      title: "等 worker 干完",
      description:
        "主动拉取力工本轮结果，适合缺少派活会话或没收到通知时使用。已结束直接返回结果或失败原因（含执行超时）。" +
        "最多等 wait_seconds 秒（默认 60），等待超时不会取消执行，可用原 ID 继续等。" +
        "取回结果后由宿主核对改动、测试和证据，再向门户汇报。",
      inputSchema: {
        worker: z.string().describe("力工 ID"),
        wait_seconds: z.number().optional().describe("最多等多少秒，默认 60，最多 300"),
      },
    },
    async ({ worker, wait_seconds }) => {
      try {
        return text(render(await waitWorker(worker, wait_seconds), await workerLabel()))
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "worker_status",
    {
      title: "力工状态",
      description:
        "立即查看力工状态、收尾状态及续派限制、派活轮次、通知宿主、目录、Harness、所选模型、原生会话、最近派活、回话和失败原因。收到通知后可核对轮次。",
      inputSchema: { worker: z.string().describe("力工 ID") },
    },
    async ({ worker }) => {
      try {
        const { worker: found, lastPrompt, lastReply } = await viewWorker(worker)
        const prompts = found.turns.filter((turn) => turn.role === "host")
        const { harness, model, session } = harnessDetails(found)
        const settlement =
          found.status === "failed"
            ? found.settlement === "confirmed"
              ? "已确认"
              : found.settlement === "unconfirmed"
                ? "未确认"
                : "未记录，视为未确认"
            : found.status === "running"
              ? "执行或收尾中"
              : "已完成"
        const lines = [
          `力工 ${found.id}《${found.title}》`,
          `状态：${found.status}`,
          `收尾状态：${settlement}`,
          `本轮派活：第 ${prompts.length} 轮，派活时间 ${prompts.at(-1)?.at ?? "（未记录）"}`,
          `本轮派活会话：${found.opencodeSession ?? "（未记录，无法自动唤醒，请用 worker_wait 或 worker_status）"}`,
          `目录：${found.directory}`,
          `Harness：${harness}`,
          `所选模型：${model}`,
          `原生会话：${session}`,
          `最近派活：${lastPrompt ?? "（还没有）"}`,
          `最近回话${found.status !== "done" && lastReply !== undefined ? "（之前轮次）" : ""}：${lastReply ?? "（还没有）"}`,
        ]
        if (found.error) lines.push(`失败原因：${found.error}`)
        const blocker = workerResumeBlocker(found)
        if (blocker) lines.push(`续派限制：${blocker}`)
        return text(lines.join("\n"))
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "worker_list",
    {
      title: "力工列表",
      description: "列出最近用过的力工（ID、标题、状态、Harness、所选模型、原生会话、目录、更新时间）。",
      inputSchema: { limit: z.number().optional().describe("最多几条，默认 10") },
    },
    async ({ limit }) => {
      try {
        const workers = await recentWorkers(limit)
        if (workers.length === 0) return text("还没有力工。")
        const lines = workers.map((worker) => {
          const at = new Date(worker.updatedAt).toISOString().slice(0, 16).replace("T", " ")
          const { harness, model, session } = harnessDetails(worker)
          return `${worker.id}  ${worker.status}  ${at}  ${worker.title}  (${worker.directory})  Harness ${harness}  模型 ${model}  原生会话 ${session}`
        })
        return text(lines.join("\n"))
      } catch (error) {
        return failure(error)
      }
    },
  )

  function renderAsk(result: AskResult, supervisorLabel: string): string {
    const { question, answer, triggerError } = result
    if (answer !== undefined) return `询问 ${question.id} 已答复：\n${answer}`
    if (triggerError)
      return `询问 ${question.id} 已落盘，但自动唤醒门户失败：${triggerError}。门户可用 okashi_wait 取到问题，你可以用 supervisor_wait 等答复。`
    return `询问 ${question.id} 待 ${supervisorLabel}（父会话 ${question.supervisorSession}）答复。首个答复保存后会尝试唤醒你；未收到通知时用 supervisor_wait 取回，同答重试不会再次唤醒。`
  }

  function hostSessionOf(extra: unknown): string | undefined {
    const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta
    return typeof meta?.["ai.opencode/sessionID"] === "string" ? (meta["ai.opencode/sessionID"] as string) : undefined
  }

  server.registerTool(
    "supervisor_report",
    {
      title: "向门户汇报",
      description:
        "向门户简报方案、进展和验收结果。派发实现任务或自己修改前必须汇报方案，简单任务也先用一句话说明打算。需确认的事项另用 supervisor_ask。" +
        "消息先落盘，再尝试唤醒门户，不阻塞当前会话。task 不填时按当前 OpenCode 会话找任务；无门户直接指挥时向用户汇报。",
      inputSchema: {
        message: z.string().describe("给门户的简报：实施方案，或进展与验收结果；附必要证据、风险和待确认项"),
        task: z.string().optional().describe("Okashi 任务 ID；不填就从当前 OpenCode 会话找"),
      },
    },
    async ({ message, task }, extra) => {
      try {
        const result = await reportToSupervisor({ message, task, hostSessionID: hostSessionOf(extra) })
        const lines = [`已记下给门户的汇报（任务 ${result.task.id}《${result.task.title}》）。`]
        if (!result.delivered) {
          lines.push(`但自动唤醒门户没成功：${result.error}。消息已落盘，门户之后可用 okashi_wait 取回。`)
        } else if (result.task.waitingSince !== undefined) {
          lines.push("门户正在等这个任务，会直接看到这条汇报。")
        } else {
          lines.push("已自动唤醒门户。")
        }
        return text(lines.join("\n"))
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "supervisor_ask",
    {
      title: "问 supervisor",
      description:
        "向门户确认重大决策、需求或方案中的歧义，以及超出授权、影响目标或限制的事项。写清问题、影响和必要上下文；授权内的小决策自主判断。" +
        "问题落盘并投递后立即返回询问 ID，首个答复保存后尝试唤醒你；未收到通知时用 supervisor_wait 取回，同答重试不会再次唤醒。确认前暂停相关实施，可继续其他工作；门户仍待用户确认时继续等待。" +
        "无门户直接指挥时向用户确认。",
      inputSchema: {
        question: z.string().describe("要问 supervisor 的具体问题，带上判断需要的最小上下文"),
        task: z.string().optional().describe("Okashi 任务 ID；不填就从当前 OpenCode 会话找"),
      },
    },
    async ({ question, task }, extra) => {
      try {
        const result = await askSupervisor({
          question,
          task,
          hostSessionID: hostSessionOf(extra),
        })
        return text(renderAsk(result, await supervisorLabel()))
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "supervisor_wait",
    {
      title: "等 supervisor 回话",
      description:
        "等某个 supervisor_ask 询问的答复，最多 wait_seconds 秒（默认 60）。已经回过的就直接返回；门户首次保存答复后会尝试唤醒你，未收到通知时可主动取回。",
      inputSchema: {
        question: z.string().describe("询问 id（supervisor_ask 返回的 q_ 开头那个）"),
        wait_seconds: z.number().optional().describe("最多等多少秒，默认 60，最多 300"),
      },
    },
    async ({ question, wait_seconds }) => {
      try {
        return text(renderAsk(await waitAnswer(question, wait_seconds), await supervisorLabel()))
      } catch (error) {
        return failure(error)
      }
    },
  )
}
