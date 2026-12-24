/** 给 host（宿主，OpenCode）用的 MCP 服务（stdio）：管理 worker（劳务派遣，Codex CLI），有事还能问 supervisor。 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import { askSupervisor, waitAnswer, type AskResult } from "./core/ask.js"
import { loadConfig } from "./core/config.js"
import { reportToSupervisor } from "./core/relay.js"
import { dispatch, recentWorkers, viewWorker, waitWorker, watchWorker, type DispatchResult } from "./core/worker.js"

const VERSION = "0.1.0"

const server = new McpServer({ name: "okashi-host", version: VERSION })

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean }

function text(value: string): ToolResult {
  return { content: [{ type: "text", text: value }] }
}

function failure(error: unknown): ToolResult {
  return { content: [{ type: "text", text: `出错了：${(error as Error).message}` }], isError: true }
}

function render(result: DispatchResult, label: string, watch?: "set" | "cancel"): string {
  const { worker, reply } = result
  const thread = worker.threadID ? `，Codex thread ${worker.threadID}` : ""
  const head = `力工 ${worker.id}《${worker.title}》，目录 ${worker.directory}${thread}，状态 ${worker.status}。`
  if (!result.stillRunning) {
    if (worker.status === "failed") throw new Error(`${head}失败原因：${worker.error ?? "未知错误"}`)
    return `${head}\n${label} 的回话：\n${reply ?? "（没有回话）"}`
  }
  if (watch === "cancel") return `${head}\n已取消本轮提醒，力工继续执行，完成、失败或执行超时后仍会通知派活会话。`
  if (watch === "set") return `${head}\n已设置一次性提醒，到时仍在运行才提醒。完成、失败或执行超时后仍会通知派活会话。`
  const wake = worker.opencodeSession
    ? "派活会话可结束本次响应，完成、失败或执行超时后会自动唤醒。需要中途提醒可用 worker_watch。"
    : "本轮缺少派活会话，无法自动唤醒或设置提醒。"
  return `${head}\n${label}还在执行。${wake}可用 worker_status 查状态、worker_wait 主动取结果。`
}

server.registerTool(
  "worker_dispatch",
  {
    title: "派活给 worker",
    description:
      "宿主的主要职责是理解目标、拆解任务、派活给力工、核对结果和向门户汇报；调查和实现优先派给 worker（劳务派遣，运行在 Codex CLI 里），" +
      "不要一上来自己全干。worker 在 directory 里干活：调查、实现、验证或审查；默认可以改该目录里的文件、跑命令，但不会等人审批。" +
      "新力工要给 directory；接着同一个力工干就带上 worker。投递后立即返回力工 ID，可结束本次响应。" +
      "完成、失败或执行超时后自动唤醒派活会话。需要中途提醒用 worker_watch，缺少会话或未收到通知用 worker_wait 或 worker_status。" +
      "拿到回话后要自己核对改动、测试和证据再向门户汇报。",
    inputSchema: {
      prompt: z.string().describe("派给 worker 的活：目标、范围、限制，一次说清楚"),
      directory: z.string().optional().describe("新力工必填：worker 干活的项目目录"),
      worker: z.string().optional().describe("已有力工的 ID；不填就新开一个"),
      title: z.string().optional().describe("新力工的标题；不填从第一句话截"),
    },
  },
  async ({ prompt, directory, worker, title }, extra) => {
    try {
      const result = await dispatch({ prompt, directory, worker, title, opencodeSession: opencodeSessionOf(extra) })
      return text(render(result, (await loadConfig()).worker_agent.label))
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
        opencodeSession: opencodeSessionOf(extra),
        afterSeconds: after_seconds,
        cancel,
      })
      return text(render(result, (await loadConfig()).worker_agent.label, cancel ? "cancel" : "set"))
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
      return text(render(await waitWorker(worker, wait_seconds), (await loadConfig()).worker_agent.label))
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
      "立即查看力工状态、派活轮次、会话、目录、Codex thread、最近派活、回话和失败原因。收到通知后可核对轮次。",
    inputSchema: { worker: z.string().describe("力工 ID") },
  },
  async ({ worker }) => {
    try {
      const { worker: found, lastPrompt, lastReply } = await viewWorker(worker)
      const prompts = found.turns.filter((turn) => turn.role === "host")
      const lines = [
        `力工 ${found.id}《${found.title}》`,
        `状态：${found.status}`,
        `本轮派活：第 ${prompts.length} 轮，派活时间 ${prompts.at(-1)?.at ?? "（未记录）"}`,
        `本轮派活会话：${found.opencodeSession ?? "（未记录，无法自动唤醒，请用 worker_wait 或 worker_status）"}`,
        `目录：${found.directory}`,
        `Codex thread：${found.threadID ?? "（还没有）"}`,
        `最近派活：${lastPrompt ?? "（还没有）"}`,
        `最近回话${found.status !== "done" && lastReply !== undefined ? "（之前轮次）" : ""}：${lastReply ?? "（还没有）"}`,
      ]
      if (found.error) lines.push(`失败原因：${found.error}`)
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
    description: "列出最近用过的力工（ID、标题、状态、目录、更新时间）。",
    inputSchema: { limit: z.number().optional().describe("最多几条，默认 10") },
  },
  async ({ limit }) => {
    try {
      const workers = await recentWorkers(limit)
      if (workers.length === 0) return text("还没有力工。")
      const lines = workers.map((worker) => {
        const at = new Date(worker.updatedAt).toISOString().slice(0, 16).replace("T", " ")
        return `${worker.id}  ${worker.status}  ${at}  ${worker.title}  (${worker.directory})`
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
  return `询问 ${question.id} 待 ${supervisorLabel}（父会话 ${question.supervisorSession}）答复。答复后会自动唤醒你，也可以用 supervisor_wait 等答复。`
}

function opencodeSessionOf(extra: unknown): string | undefined {
  const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta
  return typeof meta?.["ai.opencode/sessionID"] === "string" ? (meta["ai.opencode/sessionID"] as string) : undefined
}

server.registerTool(
  "supervisor_report",
  {
    title: "向门户汇报",
    description:
      "把这一轮的进展、结果或需要门户知道的事实发回 supervisor（门户智能体）。消息先落盘进任务记录，再自动往派活的门户会话投一条 trigger，" +
      "不阻塞你当前会话。每轮进展和最终结果都用它汇报，不要只写在自己的最终回复里；门户需要继续转达时会用 okashi_delegate 回来。" +
      "可带 task，不填就从当前 OpenCode 会话找。",
    inputSchema: {
      message: z.string().describe("给门户的汇报：完成了什么、改动或证据、遗留风险和需要门户或用户决定的事"),
      task: z.string().optional().describe("Okashi 任务 ID；不填就从当前 OpenCode 会话找"),
    },
  },
  async ({ message, task }, extra) => {
    try {
      const result = await reportToSupervisor({ message, task, opencodeSession: opencodeSessionOf(extra) })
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
      "小决策直接问 supervisor（门户智能体）：把问题和判断需要的最小上下文写清楚。问题落盘并投递后立即返回询问 ID，不等答复。" +
      "门户答复后会自动唤醒你继续。需要主动等待时，用询问 ID 调 supervisor_wait。" +
      "supervisor 觉得该由挼挼决定的，会回「待挼挼确认」和要确认什么，这时先暂停这块活并汇报。" +
      "不要用这个问开放式的技术难题，那些自己拍板。",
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
        opencodeSession: opencodeSessionOf(extra),
      })
      return text(renderAsk(result, (await loadConfig()).supervisor_agent.label))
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
      "等某个 supervisor_ask 询问的答复，最多 wait_seconds 秒（默认 60）。已经回过的就直接返回；平时不用它，门户答复会自动唤醒你。",
    inputSchema: {
      question: z.string().describe("询问 id（supervisor_ask 返回的 q_ 开头那个）"),
      wait_seconds: z.number().optional().describe("最多等多少秒，默认 60，最多 300"),
    },
  },
  async ({ question, wait_seconds }) => {
    try {
      return text(renderAsk(await waitAnswer(question, wait_seconds), (await loadConfig()).supervisor_agent.label))
    } catch (error) {
      return failure(error)
    }
  },
)

await server.connect(new StdioServerTransport())
