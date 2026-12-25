/** 门户 MCP 工具：通过宿主任务接口转达、等待、查询和答复。 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import type { DelegateResult, HostTasks } from "../host/api.js"
import { packageVersion } from "../infra/package.js"
import { redact, safeMessage } from "../infra/safety.js"

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean }

function text(value: string, cursor?: string): ToolResult {
  const body = redact(value)
  // 正文与游标分别脱敏，避免正文中的未闭合敏感块吞掉独立游标行。
  const content = cursor === undefined ? body : `${body}\nafter: ${redact(cursor)}`
  return { content: [{ type: "text", text: content }] }
}

function failure(error: unknown): ToolResult {
  return { ...text(`Okashi 出错了：${safeMessage(error)}`), isError: true }
}

function render(result: DelegateResult, label: string): string {
  const { task, reply, question } = result
  const head = `任务 ${task.id}《${task.title}》，host 会话 ${task.sessionID}，状态 ${task.status}。`
  if (question) {
    return (
      `${head}\n` +
      `${label} 中途在问你（询问 ${question.id}）：\n${question.question}\n` +
      `请直接用 okashi_answer 回答它（question: "${question.id}", answer: "你的答复"）；答完可以再用 okashi_wait 等 ${label} 的结果。`
    )
  }
  if (reply !== undefined) return `${head}\n${label} 的回话：\n${reply}`
  if (result.cursor !== undefined)
    return `${head}\n本次等待未取得新汇报或未答询问；游标未推进，可带 after 继续等待，或用 okashi_status 查看状态。`
  const wake = task.hasSupervisor
    ? `${label} 汇报或提问时会自动唤醒门户`
    : `没记下 supervisor_session，${label} 汇报时没法自动唤醒门户`
  return `${head}\n已经把话转给 ${label}，还在跑；不阻塞当前会话，${wake}。也可以用 okashi_wait 查看。`
}

export function createSupervisorMcp(hostTasks: HostTasks, loadHostLabel: () => Promise<string>): McpServer {
  const server = new McpServer({ name: "okashi", version: packageVersion })

  server.registerTool(
    "okashi_delegate",
    {
      title: "转给 host",
      description:
        "把用户的现象、目标、限制和授权范围转给 host（宿主智能体，运行在 OpenCode 里）。消息落盘并投递后立即返回任务 ID，不等回话。" +
        "需要主动等待回话或提问时，用任务 ID 调 okashi_wait。" +
        "新任务要给 directory（host 在哪个项目目录干活）；接着同一个任务说就带上 task。" +
        "调用时带上 supervisor_session（当前会话 ID），任务会记下 supervisor 父会话，host 汇报和提问才能投递回来。",
      inputSchema: {
        message: z.string().describe("要转给 host 的话：原意、限制、授权范围，不要混进你自己的建议"),
        directory: z.string().optional().describe("新任务必填：host 会话所在的项目目录"),
        task: z.string().optional().describe("已有任务的 ID；不填就新开一个任务"),
        title: z.string().optional().describe("新任务的标题；不填从第一句话截"),
        supervisor_session: z
          .string()
          .optional()
          .describe('发这条转达的 supervisor 会话 ID（环境里的 <session id="…">）；host 的提问和汇报会发回这个会话'),
      },
    },
    async ({ message, directory, task, title, supervisor_session }) => {
      try {
        const result = await hostTasks.delegate({
          message,
          directory,
          task,
          title,
          supervisorSession: supervisor_session,
        })
        return text(render(result, await loadHostLabel()), result.cursor)
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "okashi_answer",
    {
      title: "回答 host 的提问",
      description:
        "回答 host 通过 supervisor_ask 提出的问题：首个成功落盘的答复生效，随后尝试唤醒 host。" +
        "答复去除首尾空白后，相同答复重试只返回已保存内容，不重复唤醒，也不确认此前投递状态；" +
        "不同答复会报冲突，需要更正请用 okashi_delegate 带原 task 另行转达。host 未收到通知时可用 supervisor_wait 取回。",
      inputSchema: {
        question: z.string().describe("询问 id（okashi_wait 或自动唤醒消息里返回的 q_ 开头那个）"),
        answer: z.string().describe("给 host 的答复：结论、限制、或要不要等挼挼确认"),
      },
    },
    async ({ question, answer }) => {
      try {
        const {
          question: done,
          triggered,
          triggerError,
          alreadyAnswered,
        } = await hostTasks.answerQuestion(question, answer)
        if (alreadyAnswered)
          return text(
            `询问 ${done.id} 已保存相同答复：\n${done.answer}\n` +
              "本次未重复唤醒 host，此前投递状态未确认；host 可以用 supervisor_wait 取回已保存答复。",
          )
        const lines = [`已记下对询问 ${done.id} 的答复。`]
        if (triggerError) {
          lines.push(`但自动唤醒 host 没成功：${triggerError}。答复已落盘，host 可以用 supervisor_wait 取回。`)
        } else if (triggered) {
          lines.push("已自动唤醒 host 会话。")
        }
        return text(lines.join("\n"))
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "okashi_wait",
    {
      title: "等 host 的回话",
      description:
        "等某个 Okashi 任务里 host 的回话，最多 wait_seconds 秒（默认 60）。" +
        "不传 after 时优先返回本轮未答询问，否则重读本轮首条汇报。" +
        "传 after 时只取游标之后的同轮事件，跳过已答询问，拒绝旧轮游标。" +
        "返回的 after 独立行可用于下次等待；等待超时游标不推进，取消或超时只结束本次等待，不取消宿主执行。" +
        "并发等待彼此独立，消息仅由匹配本轮有效等待的调用取回，不主动重发。平时由 host 汇报和提问自动唤醒门户。",
      inputSchema: {
        task: z.string().describe("任务 ID"),
        wait_seconds: z.number().optional().describe("最多等多少秒，默认 60，最多 300"),
        after: z
          .string()
          .optional()
          .describe("原样传入上一条结果独立行中的 after 游标，只等待同轮后续事件；不传则重读"),
      },
    },
    async ({ task, wait_seconds, after }, { signal }) => {
      try {
        const result = await hostTasks.waitTask(task, wait_seconds, signal, after)
        return text(render(result, await loadHostLabel()), result.cursor)
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "okashi_status",
    {
      title: "任务状态",
      description: "看一个 Okashi 任务的状态、绑定的 host 会话，以及最近一次转达和回话。",
      inputSchema: { task: z.string().describe("任务 ID") },
    },
    async ({ task }) => {
      try {
        const { task: found, lastReply, lastSupervisor } = await hostTasks.viewTask(task)
        const lines = [
          `任务 ${found.id}《${found.title}》`,
          `状态：${found.status}`,
          `目录：${found.directory}`,
          `host 会话：${found.sessionID}`,
          `最近转达：${lastSupervisor ?? "（还没有）"}`,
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
        const tasks = await hostTasks.recentTasks(limit)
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

  return server
}
