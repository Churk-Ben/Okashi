/** 宿主任务：转达、等待、查询和首答处理，按任务绑定原生会话。 */

import { clampWait, composePrompt } from "../infra/validation.js"
import { redact, rejectCredentials, SafeError, safeMessage } from "../infra/safety.js"
import type { AnswerResult, DelegateInput, DelegateResult, HostTasks, QuestionDTO, TaskDTO, TaskView } from "./api.js"
import type { HostConfig } from "./config.js"
import type { NotifyHost } from "./notify.js"
import { HostSession, latestReply } from "./session.js"
import {
  createTask,
  listQuestions,
  listTasks,
  loadTask,
  newTask,
  updateQuestion,
  updateTask,
  type Question,
  type Task,
} from "./store.js"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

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
  session: HostSession,
  task: Task,
  turn: number,
  since: number,
  timeoutMs: number,
): Promise<{ reply?: string; question?: Question }> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const question = await waitingQuestion(task.id, since)
    const current = await loadTask(task.id)
    if (!current) throw new SafeError(`没有这个任务：${task.id}`)
    checkTurn(current, turn)
    if (question) return { question }
    const recorded = recordedReply(current, turn)
    if (recorded) return { reply: recorded.text }
    const remaining = deadline - Date.now()
    try {
      // 长轮询拿短一点，隔一会儿就看一眼 host 是不是半路来问问题了。
      await session.waitIdle(task.sessionID, Math.min(remaining, 1000))
    } catch (error) {
      if (isTimeout(error)) continue
      throw error
    }
    const reply = latestReply(await session.messages(task.sessionID), since)
    if (reply) return { reply: redact(reply) }
    // wait 在会话空闲时会立刻返回；刚发完消息时 Agent 可能还没开始跑，稍等一下再问。
    await sleep(Math.min(500, Math.max(0, deadline - Date.now())))
  }
  return { question: await waitingQuestion(task.id, since) }
}

function lastSupervisorIndex(task: Task): number {
  return task.turns.findLastIndex((turn) => turn.role === "supervisor")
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
      current.waitingSince = undefined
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
  async function waitTask(taskID: string, waitSeconds?: number): Promise<DelegateResult> {
    let task = await loadTask(taskID)
    if (!task) throw new SafeError(`没有这个任务：${taskID}`)
    const turn = lastSupervisorIndex(task)
    const since = task.turns[turn]?.at ?? task.createdAt

    const recorded = recordedReply(task, turn)
    if (recorded) return { task: taskDTO(task), reply: redact(recorded.text), stillRunning: false }

    const host = await loadHost()
    const session = await HostSession.connect(host)
    task = await updateTask(task.id, (current) => {
      checkTurn(current, turn)
      current.waitingSince = Math.max(Date.now(), current.updatedAt + 1)
    })
    const waitingSince = task.waitingSince
    let result: { reply?: string; question?: Question } = {}
    try {
      result = await waitForReply(
        session,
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
    return {
      task: taskDTO(task),
      reply: reply && redact(reply),
      question: result.question ? questionDTO(result.question) : undefined,
      stillRunning: reply === undefined,
    }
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
