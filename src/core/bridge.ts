/** 转达与收话：supervisor 的话送进绑定的 OpenCode 会话，host 的回话写回任务记录；等的时候把 host 的提问带出来。 */

import { clampWait, composePrompt, loadConfig } from "./config.js"
import { OpenCode, latestReply } from "./opencode.js"
import { listQuestions, listTasks, loadTask, newTask, saveTask, type Question, type Task } from "./store.js"

export interface DelegateInput {
  /** 要转给 host 的话：现象、目标、限制、授权范围。 */
  message: string
  /** 新任务时必填：host 在哪个项目目录里干活。 */
  directory?: string
  /** 接着已有的任务说。 */
  task?: string
  /** 新任务的标题；不填就从第一句话里截。 */
  title?: string
  /** 发这条转达的 supervisor 父会话 ID；host 汇报或提问时投回这里。 */
  supervisorSession?: string
  /** 这次最多同步等多少秒；0 表示发完就返回（默认），显式传正数才同步等。最多 300。 */
  waitSeconds?: number
}

export interface DelegateResult {
  task: Task
  reply?: string
  /** host 中途问 supervisor 的小决策；带回去让 supervisor 用 okashi_answer 回答。 */
  question?: Question
  stillRunning: boolean
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function summarize(text: string): string {
  const first = text.trim().split(/\r?\n/)[0] ?? ""
  return first.length > 40 ? first.slice(0, 40) + "…" : first || "未命名任务"
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
}

/** 这个任务自 since 起有没有 host 留下的、还没回答的询问。 */
async function waitingQuestion(taskID: string, since: number): Promise<Question | undefined> {
  const questions = await listQuestions()
  return questions.find((q) => q.taskID === taskID && q.status === "waiting" && q.createdAt >= since)
}

/** 等会话空闲并取回 since 之后最新的一条助手正文；中途 host 提问或发来汇报就先带回去。 */
async function waitForReply(
  oc: OpenCode,
  task: Task,
  since: number,
  timeoutMs: number,
): Promise<{ reply?: string; question?: Question; recorded?: boolean }> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const question = await waitingQuestion(task.id, since)
    if (question) return { question }
    const current = await loadTask(task.id)
    const recorded = current?.turns.find((turn) => turn.role === "host" && turn.at >= since)
    if (recorded) return { reply: recorded.text, recorded: true }
    const remaining = deadline - Date.now()
    try {
      // 长轮询拿短一点，隔一会儿就看一眼 host 是不是半路来问问题了。
      await oc.waitIdle(task.sessionID, Math.min(remaining, 1000))
    } catch (error) {
      if (isTimeout(error)) continue
      throw error
    }
    const reply = latestReply(await oc.messages(task.sessionID), since)
    if (reply) return { reply }
    // wait 在会话空闲时会立刻返回；刚发完消息时 Agent 可能还没开始跑，稍等一下再问。
    await sleep(Math.min(500, Math.max(0, deadline - Date.now())))
  }
  return { question: await waitingQuestion(task.id, since) }
}

async function recordReply(task: Task, reply: string): Promise<void> {
  task.turns.push({ role: "host", text: reply, at: Date.now() })
  task.status = "replied"
  await saveTask(task)
}

function lastSupervisorAt(task: Task): number | undefined {
  for (let i = task.turns.length - 1; i >= 0; i--) {
    if (task.turns[i].role === "supervisor") return task.turns[i].at
  }
  return undefined
}

export async function delegate(input: DelegateInput): Promise<DelegateResult> {
  const message = input.message.trim()
  if (!message) throw new Error("message 不能是空的")

  const oc = await OpenCode.connect()
  const host = (await loadConfig()).host_agent
  let task: Task | undefined
  let firstPrompt = message
  if (input.task) {
    task = await loadTask(input.task)
    if (!task) throw new Error(`没有这个任务：${input.task}`)
  } else {
    if (!input.directory) throw new Error("新任务需要 directory：host（宿主智能体）在哪个项目目录里干活")
    const sessionID = await oc.createSession(input.directory, input.title)
    task = newTask(input.directory, sessionID, input.title || summarize(message))
    await saveTask(task)
    // 初始提示词只在新会话的第一句话前面带一次，不记进任务轮次。
    firstPrompt = composePrompt(host.initial_prompt, message)
  }
  if (input.supervisorSession !== undefined && task.supervisorSession !== input.supervisorSession) {
    task.supervisorSession = input.supervisorSession
    await saveTask(task)
  }

  const waitMs = clampWait(input.waitSeconds, host.reply_wait_seconds, host.max_wait_seconds) * 1000
  const sentAt = Date.now()
  task.turns.push({ role: "supervisor", text: message, at: sentAt })
  task.status = "running"
  task.waitingSince = waitMs > 0 ? sentAt : undefined
  await saveTask(task)

  try {
    await oc.prompt(task.sessionID, firstPrompt)
  } catch (error) {
    task.status = "failed"
    task.waitingSince = undefined
    await saveTask(task)
    throw error
  }

  if (waitMs <= 0) return { task, stillRunning: true }
  try {
    const { reply, question, recorded } = await waitForReply(oc, task, sentAt, waitMs)
    if (question) return { task, question, stillRunning: true }
    if (reply !== undefined) {
      if (recorded) {
        task = (await loadTask(task.id)) ?? task
      } else {
        await recordReply(task, reply)
      }
      return { task, reply, stillRunning: false }
    }
    return { task, stillRunning: true }
  } finally {
    task.waitingSince = undefined
    await saveTask(task)
  }
}

/** 继续等某个任务里 host 的回话；中途 host 提问也先带问题回去。 */
export async function waitTask(taskID: string, waitSeconds?: number): Promise<DelegateResult> {
  let task = await loadTask(taskID)
  if (!task) throw new Error(`没有这个任务：${taskID}`)
  const since = lastSupervisorAt(task) ?? task.createdAt

  const recorded = task.turns.find((turn) => turn.role === "host" && turn.at >= since)
  if (recorded) return { task, reply: recorded.text, stillRunning: false }

  const oc = await OpenCode.connect()
  const host = (await loadConfig()).host_agent
  task.waitingSince = Date.now()
  await saveTask(task)
  try {
    const { reply, question, recorded } = await waitForReply(
      oc,
      task,
      since,
      clampWait(waitSeconds, host.wait_seconds, host.max_wait_seconds) * 1000,
    )
    if (question) return { task, question, stillRunning: true }
    if (reply !== undefined) {
      if (recorded) {
        task = (await loadTask(task.id)) ?? task
      } else {
        await recordReply(task, reply)
      }
      return { task, reply, stillRunning: false }
    }
    return { task, stillRunning: true }
  } finally {
    task.waitingSince = undefined
    await saveTask(task)
  }
}

export interface TaskView {
  task: Task
  lastReply?: string
  lastSupervisor?: string
}

/** 读一个任务（以及它最后两句话），给 okashi_status 用。 */
export async function viewTask(taskID: string): Promise<TaskView> {
  const task = await loadTask(taskID)
  if (!task) throw new Error(`没有这个任务：${taskID}`)
  const host = [...task.turns].reverse().find((turn) => turn.role === "host")
  const supervisor = [...task.turns].reverse().find((turn) => turn.role === "supervisor")
  return { task, lastReply: host?.text, lastSupervisor: supervisor?.text }
}

export async function recentTasks(limit = 10): Promise<Task[]> {
  return (await listTasks()).slice(0, Math.min(Math.max(limit, 1), 50))
}
