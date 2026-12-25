/** 宿主任务：转达、等待、查询和首答处理，按任务绑定原生会话。 */

import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import { clampWait, composePrompt } from "../infra/validation.js"
import { redact, rejectCredentials, SafeError, safeMessage } from "../infra/safety.js"
import type { AnswerResult, DelegateInput, DelegateResult, HostTasks, QuestionDTO, TaskDTO, TaskView } from "./api.js"
import type { HostConfig } from "./config.js"
import { readEvent } from "./events.js"
import { nativeResult, type NativeResult } from "./native-reply.js"
import type { NotifyHost } from "./notify.js"
import { HostSession, PromptRejectedError } from "./session.js"
import {
  appendReply,
  createTask,
  lastSupervisorIndex,
  listTasks,
  loadTask,
  newTask,
  registerWait,
  removeWait,
  requireInput,
  updateQuestion,
  updateTask,
  type Question,
  type Submission,
  type Task,
} from "./store.js"

function taskDTO(task: Task): TaskDTO {
  const turn = lastSupervisorIndex(task)
  const input = task.turns[turn]
  return {
    id: task.id,
    title: redact(task.title),
    directory: task.directory,
    sessionID: task.sessionID,
    hasSupervisor: !!task.supervisorSession,
    status: task.status,
    submission: input?.inputID ? (input.submission ?? "pending") : "legacy",
    execution: input?.execution,
    replySource: task.turns.slice(turn + 1).findLast((item) => item.role === "host")?.replySource,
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
  const { cursor, question, reply, replySource } = await readEvent(task, after)
  const dto = taskDTO(task)
  if (reply !== undefined) dto.replySource = replySource
  return {
    task: dto,
    cursor,
    question: question && questionDTO(question),
    reply: reply && redact(reply),
    stillRunning: dto.submission !== "legacy" && dto.status === "running",
  }
}

/** 原生核对只读；已有询问或汇报时结束轮询，由等待方统一读取。 */
async function waitForReply(
  session: HostSession | undefined,
  task: Task,
  turn: number,
  inputID: string,
  deadline: number,
  after?: string,
  signal?: AbortSignal,
): Promise<NativeResult | undefined> {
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
      const result = await nativeResult(session.messages(task.sessionID, read), inputID)
      read.throwIfAborted()
      if (result) return result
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
    const inputID = `msg_${randomUUID().replaceAll("-", "")}`
    let firstPrompt = message
    const recordDelegate = (current: Task) => {
      if (input.task) requireInput(current)
      if (input.supervisorSession !== undefined) current.supervisorSession = input.supervisorSession
      current.turns.push({ role: "supervisor", text: message, at: Date.now(), inputID, submission: "pending" })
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
    let submission: Submission
    let rejection: PromptRejectedError | undefined
    try {
      await session.prompt(task.sessionID, firstPrompt, inputID)
      submission = "accepted"
    } catch (error) {
      if (error instanceof PromptRejectedError) rejection = error
      submission = rejection ? "rejected" : "unknown"
    }
    // 网络期间可能已有汇报或发生续接，只核销对应输入，不能覆盖新一轮的状态。
    const submitted = task
    try {
      task = await updateTask(task.id, (current) => {
        const original = current.turns[turn]
        if (original?.inputID !== inputID) throw new SafeError("转达记录已变化")
        original.submission = submission
        if (lastSupervisorIndex(current) === turn && current.status === "running" && submission === "rejected")
          current.status = "failed"
      })
    } catch {
      throw new SafeError(`任务 ${submitted.id} 的提交回执未能保存，请核对原会话，勿重发`)
    }
    if (rejection) throw new SafeError(`任务 ${task.id} 本次提交被拒绝：${safeMessage(rejection)}`)
    if (lastSupervisorIndex(task) !== turn) {
      submitted.turns[turn].submission = submission
      task = submitted
    }
    return { task: taskDTO(task), stillRunning: task.status === "running" }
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
    const inputID = task.turns[turn]?.inputID

    const initial = await snapshot(task, after)
    signal?.throwIfAborted()
    if (
      initial.question ||
      initial.reply !== undefined ||
      !inputID ||
      initial.task.submission === "rejected" ||
      initial.task.execution === "failed" ||
      initial.task.execution === "interrupted"
    )
      return initial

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
    let result: NativeResult | undefined
    let readError: unknown
    try {
      result = await waitForReply(session, task, turn, inputID, deadline, after, signal)
      signal?.throwIfAborted()
    } catch (error) {
      readError = error
    } finally {
      // 同一次更新核对本轮回话并撤销自己的等待登记，避免收尾期间漏掉已落盘的汇报。
      task = await updateTask(task.id, (current) => {
        if (lastSupervisorIndex(current) !== turn) return false
        const ownWait = removeWait(current, id)
        const input = current.turns[turn]
        if (
          signal?.aborted ||
          !result ||
          input?.inputID !== inputID ||
          input.submission === "rejected" ||
          current.event !== event ||
          recordedReply(current, turn) ||
          current.status === "failed"
        )
          return ownWait
        input.execution = result.execution
        if (result.execution === "succeeded") appendReply(current, result.reply, "native")
        else if (result.execution !== "unconfirmed") current.status = "failed"
      })
    }
    signal?.throwIfAborted()
    checkTurn(task, turn)
    const final = await snapshot(task, after)
    if (readError && !final.question && final.reply === undefined) throw readError
    return final
  }

  /** 读一个任务（以及它最后两句话），给 okashi_status 用。 */
  async function viewTask(taskID: string): Promise<TaskView> {
    const task = await loadTask(taskID)
    if (!task) throw new SafeError(`没有这个任务：${taskID}`)
    const host = task.turns.slice(lastSupervisorIndex(task) + 1).findLast((turn) => turn.role === "host")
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
