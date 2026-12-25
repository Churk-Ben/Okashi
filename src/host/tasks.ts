/** 宿主任务：转达、等待、查询和首答处理，按任务绑定原生会话。 */

import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import { clampWait, composePrompt } from "../infra/validation.js"
import { redact, rejectCredentials, SafeError, safeMessage } from "../infra/safety.js"
import type { AnswerResult, DelegateInput, DelegateResult, HostTasks, QuestionDTO, TaskDTO, TaskView } from "./api.js"
import type { HostConfig } from "./config.js"
import { readEvent } from "./events.js"
import type { NotifyHost } from "./notify.js"
import { HostSession, latestReply } from "./session.js"
import {
  appendReply,
  createTask,
  lastSupervisorIndex,
  listTasks,
  loadTask,
  newTask,
  registerWait,
  removeWait,
  updateQuestion,
  updateTask,
  type Question,
  type Task,
} from "./store.js"

function taskDTO(task: Task): TaskDTO {
  return {
    id: task.id,
    title: redact(task.title),
    directory: task.directory,
    sessionID: task.sessionID,
    hasSupervisor: !!task.supervisorSession,
    status: task.status,
    updatedAt: task.updatedAt,
  }
}

function questionDTO(question: Question): QuestionDTO {
  return {
    id: question.id,
    question: redact(question.question),
    answer: question.answer && redact(question.answer),
  }
}

function summarize(text: string): string {
  const first = text.trim().split(/\r?\n/)[0] ?? ""
  return first.length > 40 ? first.slice(0, 40) + "…" : first || "未命名任务"
}

async function snapshot(task: Task, after?: string): Promise<DelegateResult> {
  const { cursor, question, reply } = await readEvent(task, after)
  return {
    task: taskDTO(task),
    cursor,
    question: question && questionDTO(question),
    reply: reply && redact(reply),
    stillRunning: reply === undefined,
  }
}

/** 只返回待保存的原生正文；已有询问或汇报时结束轮询，由等待方统一读取。 */
async function waitForReply(
  session: HostSession | undefined,
  task: Task,
  turn: number,
  since: number,
  deadline: number,
  after?: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  while (Date.now() < deadline) {
    signal?.throwIfAborted()
    const current = await loadTask(task.id)
    if (!current) throw new SafeError(`没有这个任务：${task.id}`)
    checkTurn(current, turn)
    const event = await readEvent(current, after)
    if (event.question || event.reply !== undefined) return
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    if (!session) {
      await sleep(Math.min(200, remaining), undefined, { signal })
      continue
    }
    try {
      // 长轮询拿短一点，隔一会儿就看一眼 host 是不是半路来问问题了。
      await session.waitIdle(task.sessionID, Math.min(remaining, 1000), signal)
      const budget = deadline - Date.now()
      if (budget <= 0) break
      const timeout = AbortSignal.timeout(budget)
      const read = signal ? AbortSignal.any([signal, timeout]) : timeout
      const reply = latestReply(await session.messages(task.sessionID, 20, read), since)
      read.throwIfAborted()
      if (reply) return redact(reply)
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof Error && error.name === "TimeoutError") continue
      throw error
    }
    // wait 在会话空闲时会立刻返回；刚发完消息时 Agent 可能还没开始跑，稍等一下再问。
    await sleep(Math.min(500, Math.max(0, deadline - Date.now())), undefined, { signal })
  }
}

function checkTurn(task: Task, turn: number): void {
  if (lastSupervisorIndex(task) !== turn) throw new SafeError("任务已续接，请用 okashi_status 核对当前轮次")
}

function recordedReply(task: Task, turn: number) {
  return task.turns.slice(turn + 1).find((item) => item.role === "host")
}

function formatAnswerTrigger(task: Task, question: Question, answer: string): string {
  return (
    `Okashi 任务 ${task.id}《${task.title}》里，门户已答复询问 ${question.id}：\n\n${answer}\n\n` +
    "（这是 Okashi 自动转达；请按答复继续，并把进展或结果用 supervisor_report 发回门户。）"
  )
}

export function createHostTasks(loadHost: () => Promise<HostConfig>, notify: NotifyHost): HostTasks {
  async function delegate(input: DelegateInput): Promise<DelegateResult> {
    const message = input.message.trim()
    if (!message) throw new SafeError("message 不能是空的")
    rejectCredentials(message, input.title)

    const host = await loadHost()
    const session = await HostSession.connect(host)
    let task: Task
    let firstPrompt = message
    const recordDelegate = (current: Task) => {
      if (input.supervisorSession !== undefined) current.supervisorSession = input.supervisorSession
      current.turns.push({ role: "supervisor", text: message, at: Date.now() })
      current.status = "running"
      current.waits = undefined
    }
    if (input.task) {
      task = await updateTask(input.task, recordDelegate)
    } else {
      if (!input.directory) throw new SafeError("新任务需要 directory：host（宿主智能体）在哪个项目目录里干活")
      const sessionID = await session.createSession(input.directory, input.title)
      task = newTask(input.directory, sessionID, input.title || summarize(message))
      // 初始提示词只在新会话的第一句话前面带一次，不记进任务轮次。
      firstPrompt = composePrompt(host.initial_prompt, message)
      recordDelegate(task)
      await createTask(task)
    }

    const turn = lastSupervisorIndex(task)
    try {
      await session.prompt(task.sessionID, firstPrompt)
    } catch (error) {
      await updateTask(task.id, (current) => {
        if (lastSupervisorIndex(current) !== turn || current.status !== "running") return false
        current.status = "failed"
      })
      throw error
    }
    return { task: taskDTO(task), stillRunning: true }
  }

  /** 继续等某个任务里 host 的回话；中途 host 提问也先带问题回去。 */
  async function waitTask(
    taskID: string,
    waitSeconds?: number,
    signal?: AbortSignal,
    after?: string,
  ): Promise<DelegateResult> {
    const started = Date.now()
    signal?.throwIfAborted()
    let task = await loadTask(taskID)
    if (!task) throw new SafeError(`没有这个任务：${taskID}`)
    const turn = lastSupervisorIndex(task)
    const since = task.turns[turn]?.at ?? task.createdAt

    const initial = await snapshot(task, after)
    signal?.throwIfAborted()
    if (initial.question || initial.reply !== undefined) return initial

    const host = await loadHost()
    const deadline = started + Math.floor(clampWait(waitSeconds, host.wait_seconds, host.max_wait_seconds) * 1000)
    if (Date.now() >= deadline) return initial
    // 本轮已有回话时只跟踪后续落盘事件，不能重复收录同一份原生正文。
    const session = recordedReply(task, turn) ? undefined : await HostSession.connect(host)
    const id = randomUUID()
    const event = task.event
    task = await updateTask(task.id, (current) => {
      signal?.throwIfAborted()
      checkTurn(current, turn)
      if (current.event !== event || Date.now() >= deadline) return false
      registerWait(current, id, deadline)
    })
    if (!task.waits?.some((wait) => wait.id === id)) return snapshot(task, after)
    let nativeReply: string | undefined
    try {
      nativeReply = await waitForReply(session, task, turn, since, deadline, after, signal)
      signal?.throwIfAborted()
    } finally {
      // 同一次更新核对本轮回话并撤销自己的等待登记，避免收尾期间漏掉已落盘的汇报。
      task = await updateTask(task.id, (current) => {
        if (lastSupervisorIndex(current) !== turn) return false
        const ownWait = removeWait(current, id)
        if (signal?.aborted || nativeReply === undefined || current.event !== event || recordedReply(current, turn))
          return ownWait
        appendReply(current, nativeReply)
      })
    }
    signal?.throwIfAborted()
    checkTurn(task, turn)
    return snapshot(task, after)
  }

  /** 读一个任务（以及它最后两句话），给 okashi_status 用。 */
  async function viewTask(taskID: string): Promise<TaskView> {
    const task = await loadTask(taskID)
    if (!task) throw new SafeError(`没有这个任务：${taskID}`)
    const host = [...task.turns].reverse().find((turn) => turn.role === "host")
    const supervisor = [...task.turns].reverse().find((turn) => turn.role === "supervisor")
    return {
      task: taskDTO(task),
      lastReply: host && redact(host.text),
      lastSupervisor: supervisor && redact(supervisor.text),
    }
  }

  async function recentTasks(limit = 10): Promise<TaskDTO[]> {
    return (await listTasks()).slice(0, Math.min(Math.max(limit, 1), 50)).map(taskDTO)
  }

  /** 首个落盘的答复生效；仅首次保存后尝试唤醒，重复答复不重投。 */
  async function answerQuestion(questionID: string, answer: string): Promise<AnswerResult> {
    const text = answer.trim()
    if (!text) throw new SafeError("answer 不能是空的")
    let saved = false
    const question = await updateQuestion(questionID, (current) => {
      if (current.status === "answered") {
        if (current.answer?.trim() !== text)
          throw new SafeError(
            `询问 ${current.id} 已有不同答复；需要更正请用 okashi_delegate 向原 task ${current.taskID} 另行转达`,
          )
        return false
      }
      if (current.status !== "waiting") throw new SafeError(`询问 ${current.id} 不在等待答复，不能修改`)
      rejectCredentials(text)
      current.answer = text
      current.status = "answered"
      saved = true
    })
    if (!saved) return { question: questionDTO(question), triggered: false, alreadyAnswered: true }

    try {
      const task = await loadTask(question.taskID)
      if (!task)
        return {
          question: questionDTO(question),
          triggered: false,
          triggerError: `找不到询问所属的任务：${question.taskID}`,
        }
      await notify(task.sessionID, redact(formatAnswerTrigger(task, question, text)))
      return { question: questionDTO(question), triggered: true }
    } catch (error) {
      return { question: questionDTO(question), triggered: false, triggerError: safeMessage(error) }
    }
  }

  return { delegate, recentTasks, viewTask, waitTask, answerQuestion }
}
