/** 转达与收话：supervisor 的话送进绑定的 OpenCode 会话，host 的回话写回任务记录；等的时候把 host 的提问带出来。 */

import { loadConfig } from "../entrypoints/config.js"
import { clampWait, composePrompt } from "../infra/validation.js"
import { OpenCode, latestReply } from "./opencode.js"
import {
  createTask,
  listQuestions,
  listTasks,
  loadTask,
  newTask,
  updateTask,
  type Question,
  type Task,
} from "../host/store.js"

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
  turn: number,
  since: number,
  timeoutMs: number,
): Promise<{ reply?: string; question?: Question }> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const question = await waitingQuestion(task.id, since)
    const current = await loadTask(task.id)
    if (!current) throw new Error(`没有这个任务：${task.id}`)
    checkTurn(current, turn)
    if (question) return { question }
    const recorded = recordedReply(current, turn)
    if (recorded) return { reply: recorded.text }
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

function lastSupervisorIndex(task: Task): number {
  return task.turns.findLastIndex((turn) => turn.role === "supervisor")
}

function checkTurn(task: Task, turn: number): void {
  if (lastSupervisorIndex(task) !== turn) throw new Error("任务已续接，请用 okashi_status 核对当前轮次")
}

function recordedReply(task: Task, turn: number) {
  return task.turns.slice(turn + 1).find((item) => item.role === "host")
}

export async function delegate(input: DelegateInput): Promise<DelegateResult> {
  const message = input.message.trim()
  if (!message) throw new Error("message 不能是空的")

  const oc = await OpenCode.connect()
  let task: Task
  let firstPrompt = message
  const recordDelegate = (current: Task) => {
    if (input.supervisorSession !== undefined) current.supervisorSession = input.supervisorSession
    current.turns.push({ role: "supervisor", text: message, at: Date.now() })
    current.status = "running"
    current.waitingSince = undefined
  }
  if (input.task) {
    task = await updateTask(input.task, recordDelegate)
  } else {
    if (!input.directory) throw new Error("新任务需要 directory：host（宿主智能体）在哪个项目目录里干活")
    const sessionID = await oc.createSession(input.directory, input.title)
    task = newTask(input.directory, sessionID, input.title || summarize(message))
    // 初始提示词只在新会话的第一句话前面带一次，不记进任务轮次。
    firstPrompt = composePrompt((await loadConfig()).host_agent.initial_prompt, message)
    recordDelegate(task)
    await createTask(task)
  }

  const turn = lastSupervisorIndex(task)
  try {
    await oc.prompt(task.sessionID, firstPrompt)
  } catch (error) {
    await updateTask(task.id, (current) => {
      if (lastSupervisorIndex(current) !== turn || current.status !== "running") return false
      current.status = "failed"
    })
    throw error
  }
  return { task, stillRunning: true }
}

/** 继续等某个任务里 host 的回话；中途 host 提问也先带问题回去。 */
export async function waitTask(taskID: string, waitSeconds?: number): Promise<DelegateResult> {
  let task = await loadTask(taskID)
  if (!task) throw new Error(`没有这个任务：${taskID}`)
  const turn = lastSupervisorIndex(task)
  const since = task.turns[turn]?.at ?? task.createdAt

  const recorded = recordedReply(task, turn)
  if (recorded) return { task, reply: recorded.text, stillRunning: false }

  const oc = await OpenCode.connect()
  const host = (await loadConfig()).host_agent
  task = await updateTask(task.id, (current) => {
    checkTurn(current, turn)
    current.waitingSince = Math.max(Date.now(), current.updatedAt + 1)
  })
  const waitingSince = task.waitingSince
  let result: { reply?: string; question?: Question } = {}
  try {
    result = await waitForReply(
      oc,
      task,
      turn,
      since,
      clampWait(waitSeconds, host.wait_seconds, host.max_wait_seconds) * 1000,
    )
  } finally {
    // 同一次更新核对本轮回话并撤销自己的等待登记，避免收尾期间漏掉已落盘的汇报。
    task = await updateTask(task.id, (current) => {
      if (lastSupervisorIndex(current) !== turn) return false
      const ownWait = current.waitingSince === waitingSince
      if (ownWait) current.waitingSince = undefined
      if (result.reply === undefined || recordedReply(current, turn)) return ownWait
      current.turns.push({ role: "host", text: result.reply, at: Date.now() })
      current.status = "replied"
    })
  }
  checkTurn(task, turn)
  const reply = result.question ? undefined : recordedReply(task, turn)?.text
  return { task, reply, question: result.question, stillRunning: reply === undefined }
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
