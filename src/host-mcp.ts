/** 给 host（宿主，OpenCode）用的 MCP 服务（stdio）：管理 worker（劳务派遣，Codex CLI），有事还能问 supervisor。 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import { askSupervisor, waitAnswer, type AskResult } from "./core/ask.js"
import { loadConfig } from "./core/config.js"
import { reportToSupervisor } from "./core/relay.js"
import { dispatch, recentWorkers, viewWorker, waitWorker, type DispatchResult } from "./core/worker.js"

const VERSION = "0.1.0"

const server = new McpServer({ name: "okashi-host", version: VERSION })

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean }

function text(value: string): ToolResult {
  return { content: [{ type: "text", text: value }] }
}

function failure(error: unknown): ToolResult {
  return { content: [{ type: "text", text: `出错了：${(error as Error).message}` }], isError: true }
}

function render(result: DispatchResult, label: string): string {
  const { worker, reply } = result
  const thread = worker.threadID ? `，Codex thread ${worker.threadID}` : ""
  const head = `力工 ${worker.id}《${worker.title}》，目录 ${worker.directory}${thread}，状态 ${worker.status}。`
  if (reply !== undefined) return `${head}\n${label} 的回话：\n${reply}`
  return `${head}\n活已经派给 ${label}，还在干。稍后用 worker_wait 取回话。`
}

server.registerTool(
  "worker_dispatch",
  {
    title: "派活给 worker",
    description:
      "宿主的主要职责是理解目标、拆解任务、派活给力工、核对结果和向门户汇报；调查和实现优先派给 worker（劳务派遣，运行在 Codex CLI 里），" +
      "不要一上来自己全干。worker 在 directory 里干活：调查、实现、验证或审查；默认可以改该目录里的文件、跑命令，但不会等人审批。" +
      "新力工要给 directory；接着同一个力工干就带上 worker。默认最多等 20 秒，没干完就返回「还在干」，之后用 worker_wait 继续等。" +
      "拿到回话后要自己核对改动、测试和证据再向门户汇报。",
    inputSchema: {
      prompt: z.string().describe("派给 worker 的活：目标、范围、限制，一次说清楚"),
      directory: z.string().optional().describe("新力工必填：worker 干活的项目目录"),
      worker: z.string().optional().describe("已有力工的 ID；不填就新开一个"),
      title: z.string().optional().describe("新力工的标题；不填从第一句话截"),
      wait_seconds: z.number().optional().describe("这次最多同步等多少秒，默认 20，最多 300；0 表示派完就回"),
    },
  },
  async ({ prompt, directory, worker, title, wait_seconds }) => {
    try {
      const result = await dispatch({ prompt, directory, worker, title, waitSeconds: wait_seconds })
      return text(render(result, (await loadConfig()).worker_agent.label))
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
      "等某个力工这一轮的回话，最多 wait_seconds 秒（默认 60）。已经回过的就直接返回。" +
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
    description: "看一个力工的状态、目录、Codex thread，以及最近一次派活和回话。",
    inputSchema: { worker: z.string().describe("力工 ID") },
  },
  async ({ worker }) => {
    try {
      const { worker: found, lastPrompt, lastReply } = await viewWorker(worker)
      const lines = [
        `力工 ${found.id}《${found.title}》`,
        `状态：${found.status}`,
        `目录：${found.directory}`,
        `Codex thread：${found.threadID ?? "（还没有）"}`,
        `最近派活：${lastPrompt ?? "（还没有）"}`,
        `最近回话：${lastReply ?? "（还没有）"}`,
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
  const lines = [
    `询问 ${question.id} 已投给 ${supervisorLabel}（父会话 ${question.supervisorSession}），不阻塞当前会话；门户答复后会自动唤醒你，也可以稍后用 supervisor_wait 继续等。`,
  ]
  if (triggerError) lines.push(`但自动唤醒门户没成功：${triggerError}。问题已落盘，门户之后可用 okashi_wait 取到。`)
  return lines.join("\n")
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
      "小决策直接问 supervisor（门户智能体）：把问题和判断需要的最小上下文写清楚。问题落盘后会直接往门户会话投 trigger，不阻塞你当前会话；" +
      "门户答复后会自动唤醒你继续，你可以在汇报里说明等答复再继续。" +
      "supervisor 觉得该由挼挼决定的，会回「待挼挼确认」和要确认什么，这时先暂停这块活并汇报。" +
      "默认不等待（wait_seconds 默认 0）；显式传正数才同步等，没回就用 supervisor_wait 继续等。不要用这个问开放式的技术难题，那些自己拍板。",
    inputSchema: {
      question: z.string().describe("要问 supervisor 的具体问题，带上判断需要的最小上下文"),
      wait_seconds: z
        .number()
        .optional()
        .describe("这次最多同步等多少秒；默认看 supervisor_agent.ask_wait_seconds（默认 0，不阻塞）"),
      task: z.string().optional().describe("Okashi 任务 ID；不填就从当前 OpenCode 会话找"),
    },
  },
  async ({ question, wait_seconds, task }, extra) => {
    try {
      const result = await askSupervisor({
        question,
        task,
        opencodeSession: opencodeSessionOf(extra),
        waitSeconds: wait_seconds,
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
