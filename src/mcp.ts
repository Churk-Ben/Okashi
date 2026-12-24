/** 给 Miyu 用的 MCP 服务（stdio）：把话转给 OpenCode 里的 Astra，再把回话收回来。 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import { answerQuestion } from "./ask.js"
import { delegate, recentTasks, viewTask, waitTask, type DelegateResult } from "./bridge.js"
import { loadConfig } from "./config.js"

const VERSION = "0.1.0"

const server = new McpServer({ name: "okashi", version: VERSION })

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean }

function text(value: string): ToolResult {
  return { content: [{ type: "text", text: value }] }
}

function failure(error: unknown): ToolResult {
  return { content: [{ type: "text", text: `Okashi 出错了：${(error as Error).message}` }], isError: true }
}

function render(result: DelegateResult, label: string): string {
  const { task, reply, question } = result
  const head = `任务 ${task.id}《${task.title}》，OpenCode 会话 ${task.sessionID}，状态 ${task.status}。`
  if (question) {
    return (
      `${head}\n` +
      `${label} 中途在问你（询问 ${question.id}）：\n${question.question}\n` +
      `请直接用 okashi_answer 回答它（question: "${question.id}", answer: "你的答复"）；答完可以再用 okashi_wait 等 ${label} 的结果。`
    )
  }
  if (reply) return `${head}\n${label} 的回话：\n${reply}`
  return `${head}\n已经把话转给 ${label}，还在跑。稍后用 okashi_wait 取回话。`
}

server.registerTool(
  "okashi_delegate",
  {
    title: "转给 Astra",
    description:
      "把用户的现象、目标、限制和授权范围转给 OpenCode 会话里的 Astra（负责工程调度的人），并尽量带回它的回话。" +
      "新任务要给 directory（Astra 在哪个项目目录干活）；接着同一个任务说就带上 task。" +
      "默认最多等 20 秒，Astra 没回就返回「还在跑」，之后用 okashi_wait 继续等。" +
      "在 Miyu 里调用时带上 miyu_session（当前会话 ID），任务会记下父会话，Astra 需要问你小决策时才能投递回来。",
    inputSchema: {
      message: z.string().describe("要转给 Astra 的话：原意、限制、授权范围，不要混进你自己的建议"),
      directory: z.string().optional().describe("新任务必填：OpenCode 会话所在的项目目录"),
      task: z.string().optional().describe("已有任务的 ID；不填就新开一个任务"),
      title: z.string().optional().describe("新任务的标题；不填从第一句话截"),
      miyu_session: z
        .string()
        .optional()
        .describe("发这条转达的 Miyu 会话 ID（环境里的 <session id=\"…\">）；记进任务，Astra 问小决策时投递回这个会话"),
      wait_seconds: z.number().optional().describe("这次最多同步等多少秒，默认 20，最多 300；0 表示发完就回"),
    },
  },
  async ({ message, directory, task, title, miyu_session, wait_seconds }) => {
    try {
      const result = await delegate({
        message,
        directory,
        task,
        title,
        miyuSession: miyu_session,
        waitSeconds: wait_seconds,
      })
      return text(render(result, (await loadConfig()).host_agent.label))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "okashi_answer",
  {
    title: "回答 Astra 的提问",
    description: "回答 Astra 在任务中途通过 miyu_ask 提的小决策：带上询问 id 和你的答复，答复会送回正在等它的 Astra。",
    inputSchema: {
      question: z.string().describe("询问 id（okashi_delegate / okashi_wait 返回的 q_ 开头那个）"),
      answer: z.string().describe("给 Astra 的答复：结论、限制、或要不要等挼挼确认"),
    },
  },
  async ({ question, answer }) => {
    try {
      const done = await answerQuestion(question, answer)
      return text(`已把答复送给 Astra（询问 ${done.id}）。`)
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "okashi_wait",
  {
    title: "等 Astra 的回话",
    description: "等某个 Okashi 任务里 Astra 的回话，最多 wait_seconds 秒（默认 60）。之前已经收到的就直接返回。",
    inputSchema: {
      task: z.string().describe("任务 ID"),
      wait_seconds: z.number().optional().describe("最多等多少秒，默认 60，最多 300"),
    },
  },
  async ({ task, wait_seconds }) => {
    try {
      return text(render(await waitTask(task, wait_seconds), (await loadConfig()).host_agent.label))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "okashi_status",
  {
    title: "任务状态",
    description: "看一个 Okashi 任务的状态、绑定的 OpenCode 会话，以及最近一次转达和回话。",
    inputSchema: { task: z.string().describe("任务 ID") },
  },
  async ({ task }) => {
    try {
      const { task: found, lastReply, lastMiyu } = await viewTask(task)
      const lines = [
        `任务 ${found.id}《${found.title}》`,
        `状态：${found.status}`,
        `目录：${found.directory}`,
        `OpenCode 会话：${found.sessionID}`,
        `最近转达：${lastMiyu ?? "（还没有）"}`,
        `最近回话：${lastReply ?? "（还没有）"}`,
      ]
      return text(lines.join("\n"))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "okashi_list",
  {
    title: "任务列表",
    description: "列出最近的 Okashi 任务（ID、标题、状态、更新时间）。",
    inputSchema: { limit: z.number().optional().describe("最多几条，默认 10") },
  },
  async ({ limit }) => {
    try {
      const tasks = await recentTasks(limit)
      if (tasks.length === 0) return text("还没有 Okashi 任务。")
      const lines = tasks.map((task) => {
        const at = new Date(task.updatedAt).toISOString().slice(0, 16).replace("T", " ")
        return `${task.id}  ${task.status}  ${at}  ${task.title}  (${task.directory})`
      })
      return text(lines.join("\n"))
    } catch (error) {
      return failure(error)
    }
  },
)

await server.connect(new StdioServerTransport())
