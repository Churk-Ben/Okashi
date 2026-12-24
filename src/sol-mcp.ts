/** 给 Astra（OpenCode 里）用的 MCP 服务（stdio）：管理力工 Sol（Codex CLI）。 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import { askMiyu, waitAnswer, type AskResult } from "./ask.js"
import { loadConfig } from "./config.js"
import { dispatch, recentWorkers, viewWorker, waitWorker, type DispatchResult } from "./sol.js"

const VERSION = "0.1.0"

const server = new McpServer({ name: "okashi-sol", version: VERSION })

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean }

function text(value: string): ToolResult {
  return { content: [{ type: "text", text: value }] }
}

function failure(error: unknown): ToolResult {
  return { content: [{ type: "text", text: `派活出错了：${(error as Error).message}` }], isError: true }
}

function render(result: DispatchResult, label: string): string {
  const { worker, reply } = result
  const thread = worker.threadID ? `，Codex thread ${worker.threadID}` : ""
  const head = `力工 ${worker.id}《${worker.title}》，目录 ${worker.directory}${thread}，状态 ${worker.status}。`
  if (reply !== undefined) return `${head}\n${label} 的回话：\n${reply}`
  return `${head}\n活已经派给 ${label}，还在干。稍后用 sol_wait 取回话。`
}

server.registerTool(
  "sol_dispatch",
  {
    title: "派活给 Sol",
    description:
      "把一块活派给 Sol（Codex CLI 里的力工）：调查、实现、验证或审查。Sol 在 directory 里干活，" +
      "默认可以改该目录里的文件、跑命令，但不会等人审批。新力工要给 directory；接着同一个力工干就带上 worker。" +
      "默认最多等 20 秒，没干完就返回「还在干」，之后用 sol_wait 继续等。等你拿到回话要自己核对结果。",
    inputSchema: {
      prompt: z.string().describe("派给 Sol 的活：目标、范围、限制，一次说清楚"),
      directory: z.string().optional().describe("新力工必填：Sol 干活的项目目录"),
      worker: z.string().optional().describe("已有力工的 ID；不填就新开一个"),
      title: z.string().optional().describe("新力工的标题；不填从第一句话截"),
      wait_seconds: z.number().optional().describe("这次最多同步等多少秒，默认 20，最多 300；0 表示派完就回"),
    },
  },
  async ({ prompt, directory, worker, title, wait_seconds }) => {
    try {
      return text(render(await dispatch({ prompt, directory, worker, title, waitSeconds: wait_seconds }), (await loadConfig()).worker_agent.label))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "sol_wait",
  {
    title: "等 Sol 干完",
    description: "等某个力工这一轮的回话，最多 wait_seconds 秒（默认 60）。已经回过的就直接返回。",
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
  "sol_status",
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
  "sol_list",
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

function renderAsk(result: AskResult): string {
  const { question, answer } = result
  if (answer !== undefined) return `询问 ${question.id} 已答复：\n${answer}`
  return `询问 ${question.id} 已投给 Miyu（父会话 ${question.miyuSession}），还没回。稍后用 miyu_wait 继续等。`
}

server.registerTool(
  "miyu_ask",
  {
    title: "问 Miyu",
    description:
      "小决策直接问 Miyu（个人助手）：把问题和判断需要的最小上下文写清楚，Miyu 会把答复投回派活的 Miyu 父会话并返回回话。" +
      "Miyu 觉得该由挼挼决定的，会回「待挼挼确认」和要确认什么，这时先暂停这块活并汇报。" +
      "默认最多等 60 秒，没回就返回询问 id，再用 miyu_wait 继续等。不要用这个问开放式的技术难题，那些自己拍板。",
    inputSchema: {
      question: z.string().describe("要问 Miyu 的具体问题，带上判断需要的最小上下文"),
      wait_seconds: z.number().optional().describe("这次最多同步等多少秒，默认看 supervisor_agent.ask_wait_seconds"),
      task: z.string().optional().describe("Okashi 任务 ID；不填就从当前 OpenCode 会话找"),
    },
  },
  async ({ question, wait_seconds, task }, extra) => {
    try {
      const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta
      const opencodeSession = typeof meta?.["ai.opencode/sessionID"] === "string" ? (meta["ai.opencode/sessionID"] as string) : undefined
      return text(renderAsk(await askMiyu({ question, task, opencodeSession, waitSeconds: wait_seconds })))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "miyu_wait",
  {
    title: "等 Miyu 回话",
    description: "等某个 miyu_ask 询问的答复，最多 wait_seconds 秒（默认 60）。已经回过的就直接返回。",
    inputSchema: {
      question: z.string().describe("询问 id（miyu_ask 返回的 q_ 开头那个）"),
      wait_seconds: z.number().optional().describe("最多等多少秒，默认 60，最多 300"),
    },
  },
  async ({ question, wait_seconds }) => {
    try {
      return text(renderAsk(await waitAnswer(question, wait_seconds)))
    } catch (error) {
      return failure(error)
    }
  },
)

await server.connect(new StdioServerTransport())
