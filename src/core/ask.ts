/** host 问 supervisor 小决策：问题落盘并往门户会话投 trigger；门户答完写回询问记录，并唤醒正在等或空闲的 host。 */

import { clampWait, loadConfig } from "./config.js"
import { findTask, formatAnswerTrigger, formatQuestionTrigger, triggerHost, triggerSupervisor } from "./relay.js"
import { loadQuestion, loadTask, newQuestion, saveQuestion, type Question } from "./store.js"

export interface AskInput {
  /** 要问 supervisor 的具体问题，带上判断需要的最小上下文。 */
  question: string
  /** host 所在的 OpenCode 会话 ID；MCP 调用时会自动带上，用来找任务。 */
  opencodeSession?: string
  /** 直接指定任务；不填就按 OpenCode 会话找。 */
  task?: string
  /** 这次最多同步等多少秒；默认 0 不阻塞，显式传正数才等（默认值看 supervisor_agent.ask_wait_seconds）。 */
  waitSeconds?: number
}

export interface AskResult {
  question: Question
  answer?: string
  waiting: boolean
  /** 投 trigger 失败时的原因；问题已经落盘，可以让门户之后用 okashi_wait 查看。 */
  triggerError?: string
}

export interface AnswerResult {
  question: Question
  /** 是否往 host 会话投了答复 trigger；host 正在同步等时由它自己取回，不重复投。 */
  triggered: boolean
  triggerError?: string
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function poll(questionID: string, timeoutMs: number): Promise<AskResult> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const question = await loadQuestion(questionID)
    if (!question) throw new Error(`没有这个询问：${questionID}`)
    if (question.status === "answered") return { question, answer: question.answer ?? "", waiting: false }
    if (question.status === "failed") throw new Error(`supervisor 没回上来：${question.error ?? "未知原因"}`)
    if (Date.now() >= deadline) return { question, waiting: true }
    await sleep(200)
  }
}

export async function askSupervisor(input: AskInput): Promise<AskResult> {
  const text = input.question.trim()
  if (!text) throw new Error("question 不能是空的")

  const task = await findTask(input)
  if (!task)
    throw new Error("找不到对应的 Okashi 任务：确认这是 supervisor 通过 okashi_delegate 转来的活，或者直接给 task")
  if (!task.supervisorSession)
    throw new Error("这个任务没记下 supervisor 父会话：请 supervisor 调 okashi_delegate 时带上 supervisor_session")

  const question = newQuestion(task.id, task.supervisorSession, text)
  await saveQuestion(question)

  let triggerError: string | undefined
  // 门户正在 okashi_delegate / okashi_wait 里同步等时，等待那边会直接带回询问；否则直接投 trigger 唤醒。
  if (task.waitingSince === undefined) {
    try {
      await triggerSupervisor(task, formatQuestionTrigger(task, question))
    } catch (error) {
      triggerError = (error as Error).message
    }
  }

  const supervisor = (await loadConfig()).supervisor_agent
  const waitMs = clampWait(input.waitSeconds, supervisor.ask_wait_seconds, supervisor.max_wait_seconds) * 1000
  if (waitMs <= 0) return { question, waiting: true, triggerError }

  question.waitingUntil = Date.now() + waitMs
  await saveQuestion(question)
  try {
    const result = await poll(question.id, waitMs)
    return { ...result, triggerError }
  } finally {
    const latest = await loadQuestion(question.id)
    if (latest) {
      latest.waitingUntil = undefined
      await saveQuestion(latest)
    }
  }
}

/** 继续等某个询问的答复。 */
export async function waitAnswer(questionID: string, waitSeconds?: number): Promise<AskResult> {
  const supervisor = (await loadConfig()).supervisor_agent
  return poll(questionID, clampWait(waitSeconds, supervisor.wait_seconds, supervisor.max_wait_seconds) * 1000)
}

/** 写回答复；如果 host 不在同步等，就往它的 OpenCode 会话投一条 trigger。 */
export async function answerQuestion(questionID: string, answer: string): Promise<AnswerResult> {
  const text = answer.trim()
  if (!text) throw new Error("answer 不能是空的")
  const question = await loadQuestion(questionID)
  if (!question) throw new Error(`没有这个询问：${questionID}`)
  question.answer = text
  question.status = "answered"
  await saveQuestion(question)

  const task = await loadTask(question.taskID)
  if (!task) return { question, triggered: false, triggerError: `找不到询问所属的任务：${question.taskID}` }
  if (question.waitingUntil !== undefined && question.waitingUntil > Date.now()) {
    return { question, triggered: false }
  }
  try {
    await triggerHost(task, formatAnswerTrigger(task, question, text))
    return { question, triggered: true }
  } catch (error) {
    return { question, triggered: false, triggerError: (error as Error).message }
  }
}
