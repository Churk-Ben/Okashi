/** 转达与收话：Miyu 的话送进绑定的 OpenCode 会话，Astra 的回话写回任务记录。 */

import { OpenCode, latestReply } from "./opencode.js"
import { listTasks, loadTask, newTask, saveTask, type Task } from "./store.js"

export interface DelegateInput {
  /** 要转给 Astra 的话：现象、目标、限制、授权范围。 */
  message: string
  /** 新任务时必填：Astra 在哪个项目目录里干活。 */
  directory?: string
  /** 接着已有的任务说。 */
  task?: string
  /** 新任务的标题；不填就从第一句话里截。 */
  title?: string
  /** 这次最多同步等多少秒；0 表示发完就返回。默认 20，最多 300。 */
  waitSeconds?: number
}

export interface DelegateResult {
  task: Task
  reply?: string
  stillRunning: boolean
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function clampSeconds(value: number | undefined, fallback: number): number {
  if (value === undefined || Number.isNaN(value)) return fallback
  return Math.min(Math.max(value, 0), 300)
}

function summarize(text: string): string {
  const first = text.trim().split(/\r?\n/)[0] ?? ""
  return first.length > 40 ? first.slice(0, 40) + "…" : first || "未命名任务"
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
}

/** 等会话空闲并取回 since 之后最新的一条助手正文；到时间还没有就返回 undefined。 */
async function waitForReply(oc: OpenCode, task: Task, since: number, timeoutMs: number): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now()
    try {
      await oc.waitIdle(task.sessionID, Math.min(remaining, 30_000))
    } catch (error) {
      if (isTimeout(error)) continue
      throw error
    }
    const reply = latestReply(await oc.messages(task.sessionID), since)
    if (reply) return reply
    // wait 在会话空闲时会立刻返回；刚发完消息时 Agent 可能还没开始跑，稍等一下再问。
    await sleep(Math.min(500, Math.max(0, deadline - Date.now())))
  }
  return undefined
}

async function recordReply(task: Task, reply: string): Promise<void> {
  task.turns.push({ role: "astra", text: reply, at: Date.now() })
  task.status = "replied"
  await saveTask(task)
}

function lastMiyuAt(task: Task): number | undefined {
  for (let i = task.turns.length - 1; i >= 0; i--) {
    if (task.turns[i].role === "miyu") return task.turns[i].at
  }
  return undefined
}

export async function delegate(input: DelegateInput): Promise<DelegateResult> {
  const message = input.message.trim()
  if (!message) throw new Error("message 不能是空的")

  const oc = await OpenCode.connect()
  let task: Task | undefined
  if (input.task) {
    task = await loadTask(input.task)
    if (!task) throw new Error(`没有这个任务：${input.task}`)
  } else {
    if (!input.directory) throw new Error("新任务需要 directory：Astra 在哪个项目目录里干活")
    const sessionID = await oc.createSession(input.directory, input.title)
    task = newTask(input.directory, sessionID, input.title || summarize(message))
    await saveTask(task)
  }

  const sentAt = Date.now()
  task.turns.push({ role: "miyu", text: message, at: sentAt })
  task.status = "running"
  await saveTask(task)

  try {
    await oc.prompt(task.sessionID, message)
  } catch (error) {
    task.status = "failed"
    await saveTask(task)
    throw error
  }

  const reply = await waitForReply(oc, task, sentAt, clampSeconds(input.waitSeconds, 20) * 1000)
  if (reply) await recordReply(task, reply)
  return { task, reply, stillRunning: reply === undefined }
}

/** 继续等某个任务里 Astra 的回话。 */
export async function waitTask(taskID: string, waitSeconds?: number): Promise<DelegateResult> {
  const task = await loadTask(taskID)
  if (!task) throw new Error(`没有这个任务：${taskID}`)
  const since = lastMiyuAt(task) ?? task.createdAt

  const recorded = task.turns.find((turn) => turn.role === "astra" && turn.at >= since)
  if (recorded) return { task, reply: recorded.text, stillRunning: false }

  const oc = await OpenCode.connect()
  const reply = await waitForReply(oc, task, since, clampSeconds(waitSeconds, 60) * 1000)
  if (reply) await recordReply(task, reply)
  return { task, reply, stillRunning: reply === undefined }
}

export interface TaskView {
  task: Task
  lastReply?: string
  lastMiyu?: string
}

/** 读一个任务（以及它最后两句话），给 okashi_status 用。 */
export async function viewTask(taskID: string): Promise<TaskView> {
  const task = await loadTask(taskID)
  if (!task) throw new Error(`没有这个任务：${taskID}`)
  const astra = [...task.turns].reverse().find((turn) => turn.role === "astra")
  const miyu = [...task.turns].reverse().find((turn) => turn.role === "miyu")
  return { task, lastReply: astra?.text, lastMiyu: miyu?.text }
}

export async function recentTasks(limit = 10): Promise<Task[]> {
  return (await listTasks()).slice(0, Math.min(Math.max(limit, 1), 50))
}
