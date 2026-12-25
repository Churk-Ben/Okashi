/** 门户 MCP 工具：通过宿主任务接口转达、等待、查询和答复。 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import type { DelegateResult, HostTasks, TaskDTO } from "../host/api.js"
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

function localStatus(task: TaskDTO): string {
  return task.status === "running" ? "running（本地未结）" : task.status
}

/** 提交回执只说明接收结果，不从本地状态或回话正文推断原生执行状态。 */
function submissionText(task: TaskDTO): string {
  const labels: Record<TaskDTO["submission"], string> = {
    pending: "回执待确认",
    accepted: "回执已核对，仅确认入队",
    unknown: "接收结果未知",
    rejected: "本轮提交被明确拒绝",
    legacy: "无指定输入 ID，仅可只读查询",
  }
  const receipt = `提交状态：${task.submission}（${labels[task.submission]}）。`
  if (task.submission === "pending" || task.submission === "unknown")
    return `${receipt}任务 ${task.id} 请先核对原任务、原生会话与已有操作，勿重发。`
  if (task.submission === "legacy") return `${receipt}此旧任务不能续接。`
  return receipt
}

/** 仅呈现宿主核对的结果，不从提交回执、本地状态或汇报正文推断原生执行结果。 */
function executionText(task: TaskDTO): string {
  switch (task.execution) {
    case "succeeded":
      return "执行判定：succeeded（按指定输入 ID 核对，唯一归属的成功原生回话；不代表验收通过）。"
    case "failed":
      return "执行判定：failed（本轮原生执行失败，不提供失败残文；明确汇报单独展示）。"
    case "interrupted":
      return "执行判定：interrupted（本轮原生执行已中断，不提供中断残文；明确汇报单独展示）。"
    case "unconfirmed":
      return "执行判定：unconfirmed（无法可靠关联本轮执行或缺少终态，只以明确汇报为准）。"
    default:
      return "执行判定：未核对（提交回执与本地状态不能代替原生执行判定）。"
  }
}

/** 明确汇报独立展示，原生正文必须满足宿主给出的成功判定。 */
function omitNativeReply(task: TaskDTO): boolean {
  if (task.replySource === "report") return false
  if (task.replySource === "native") return task.execution !== "succeeded"
  return task.execution === "failed" || task.execution === "interrupted" || task.execution === "unconfirmed"
}

function replySource(source: TaskDTO["replySource"]): string {
  if (source === "report") return "明确汇报"
  if (source === "native") return "原生回话"
  return "未记录"
}

function render(result: DelegateResult, label: string): string {
  const { task, reply, question } = result
  const head = [
    `任务 ${task.id}《${task.title}》，host 会话 ${task.sessionID}。`,
    `本地状态：${localStatus(task)}。`,
    submissionText(task),
    executionText(task),
    `回话来源：${replySource(task.replySource)}。`,
  ].join("\n")
  if (task.submission === "legacy" && question) return `${head}\n旧询问 ${question.id}（只读）：\n${question.question}`
  if (question) {
    return (
      `${head}\n` +
      `${label} 中途在问你（询问 ${question.id}）：\n${question.question}\n` +
      `请直接用 okashi_answer 回答它（question: "${question.id}", answer: "你的答复"）；答完可以再用 okashi_wait 等 ${label} 的结果。`
    )
  }
  if (reply !== undefined) {
    if (omitNativeReply(task)) return `${head}\n原生或来源未确认的正文未交付，请以本轮明确汇报为准。`
    return `${head}\n${label} 的回话：\n${reply}`
  }
  if (task.submission === "legacy") return `${head}\n只能用 okashi_status 或 okashi_wait 查询已有记录。`
  if (task.submission === "rejected") return head
  if (result.cursor !== undefined)
    return `${head}\n本次等待未取得新汇报或未答询问；游标未推进，可带 after 继续等待，或用 okashi_status 查看状态。`
  const wake = task.hasSupervisor
    ? `${label} 后续汇报或提问时会尝试唤醒门户`
    : `没记下 supervisor_session，${label} 汇报时没法自动唤醒门户`
  return `${head}\n本次返回未包含宿主回话；${wake}。可用 okashi_status 核对记录，或用 okashi_wait 查看回话。`
}

export function createSupervisorMcp(hostTasks: HostTasks, loadHostLabel: () => Promise<string>): McpServer {
  const server = new McpServer({ name: "okashi", version: packageVersion })

  server.registerTool(
    "okashi_delegate",
    {
      title: "转给 host",
      description:
        "把用户的现象、目标、限制和授权范围转给 host（宿主智能体，运行在 OpenCode 里）。登记新轮并提交后返回任务 ID 与提交状态，不等执行结束。" +
        "accepted 仅表示指定输入的入队回执已核对，不代表执行成功；本地 running 只表示未结，执行判定单独展示，缺省未核对。" +
        "pending 或 unknown 表示提交回执未确认；须先核对原任务、原生会话及已有操作，勿重发；明确拒绝会报错，均不自动重投。" +
        "legacy 表示旧记录无指定输入 ID，仅可只读查询，不能续接。" +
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
        "不传 after 时优先返回本轮未答询问，其次重读本轮首条明确汇报。" +
        "传 after 时只取游标之后的同轮事件，跳过已答询问，拒绝旧轮游标。" +
        "返回的 after 独立行可用于下次等待；等待超时游标不推进，取消或超时只结束本次等待，不取消宿主执行。" +
        "无明确汇报时才按指定输入 ID 核对本轮执行，只交付唯一归属且成功终止的原生正文。" +
        "插入其他用户输入或缺少可靠终态时标记 unconfirmed，只信明确汇报；failed 或 interrupted 不提供残文。" +
        "提交回执与执行状态分开展示，明确汇报与原生回话分别标示；pending 或 unknown 先核对任务与会话，勿重发，legacy 仅查询已有记录。" +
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
      description:
        "看一个 Okashi 任务的本地状态、提交回执、执行判定、绑定的 host 会话及最近转达和回话来源。" +
        "running 只表示本地未结；accepted 仅确认入队，执行判定缺省未核对。succeeded 表示唯一归属的成功原生回话，failed 或 interrupted 不提供残文，unconfirmed 只信明确汇报。" +
        "pending 或 unknown 请核对原任务与会话，勿重发；legacy 仅供只读查询。",
      inputSchema: { task: z.string().describe("任务 ID") },
    },
    async ({ task }) => {
      try {
        const { task: found, lastReply, lastSupervisor } = await hostTasks.viewTask(task)
        const lines = [
          `任务 ${found.id}《${found.title}》`,
          `本地状态：${localStatus(found)}`,
          submissionText(found),
          executionText(found),
          `目录：${found.directory}`,
          `host 会话：${found.sessionID}`,
          `最近转达：${lastSupervisor ?? "（还没有）"}`,
          `最近回话来源：${replySource(found.replySource)}`,
          `最近回话：${lastReply === undefined ? "（还没有）" : omitNativeReply(found) ? "（原生或来源未确认的正文未交付，只以明确汇报为准）" : lastReply}`,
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
      description:
        "列出最近的 Okashi 任务（ID、标题、本地状态、提交回执、执行判定、回话来源、更新时间）。" +
        "running 仅表示本地未结。pending 或 unknown 须先核对，勿重发；legacy 旧记录只读。",
      inputSchema: { limit: z.number().optional().describe("最多几条，默认 10") },
    },
    async ({ limit }) => {
      try {
        const tasks = await hostTasks.recentTasks(limit)
        if (tasks.length === 0) return text("还没有 Okashi 任务。")
        const lines = tasks.map((task) => {
          const at = new Date(task.updatedAt).toISOString().slice(0, 16).replace("T", " ")
          return (
            `${task.id}  本地状态 ${localStatus(task)}  ${at}  ${task.title}  (${task.directory})\n` +
            `${submissionText(task)}\n${executionText(task)}回话来源：${replySource(task.replySource)}。`
          )
        })
        return text(lines.join("\n"))
      } catch (error) {
        return failure(error)
      }
    },
  )

  return server
}
