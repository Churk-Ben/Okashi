/** host 问 supervisor 小决策：问题落盘并往门户会话投 trigger；门户答完写回询问记录，并唤醒正在等或空闲的 host。 */

import { loadConfig } from "../entrypoints/config.js"
import { clampWait } from "../infra/validation.js"
import { findTask, formatAnswerTrigger, formatQuestionTrigger, triggerHost, triggerSupervisor } from "./relay.js"
import { createQuestion, loadQuestion, loadTask, newQuestion, updateQuestion, type Question } from "../host/store.js"

export interface AskInput {
  /** 要问 supervisor 的具体问题，带上判断需要的最小上下文。 */
  question: string
  /** host 所在的 OpenCode 会话 ID；MCP 调用时会自动带上，用来找任务。 */
  opencodeSession?: string
  /** 直接指定任务；不填就按 OpenCode 会话找。 */
  task?: string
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
  /** 本次调用是否成功往 host 会话投了答复 trigger。 */
  triggered: boolean
  /** 同答重试只返回已保存的答复，不能确认此前是否投递成功。 */
  alreadyAnswered?: boolean
  triggerError?: string
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** 等某个询问的答复，超时后仍可凭询问 ID 取回。 */
export async function waitAnswer(questionID: string, waitSeconds?: number): Promise<AskResult> {
  const supervisor = (await loadConfig()).supervisor_agent
  const deadline = Date.now() + clampWait(waitSeconds, supervisor.wait_seconds, supervisor.max_wait_seconds) * 1000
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
  await createQuestion(question)

  let triggerError: string | undefined
  // 门户正在 okashi_wait 里等时，由等待方直接带回询问，避免重复唤醒。
  if (task.waitingSince === undefined) {
    try {
      await triggerSupervisor(task, formatQuestionTrigger(task, question))
    } catch (error) {
      triggerError = (error as Error).message
    }
  }

  return { question, waiting: true, triggerError }
}

/** 首个落盘的答复生效；仅首次保存后尝试唤醒，重复答复不重投。 */
export async function answerQuestion(questionID: string, answer: string): Promise<AnswerResult> {
  const text = answer.trim()
  if (!text) throw new Error("answer 不能是空的")
  let saved = false
  const question = await updateQuestion(questionID, (current) => {
    if (current.status === "answered") {
      if (current.answer?.trim() !== text)
        throw new Error(
          `询问 ${current.id} 已有不同答复；需要更正请用 okashi_delegate 向原 task ${current.taskID} 另行转达`,
        )
      return false
    }
    if (current.status !== "waiting") throw new Error(`询问 ${current.id} 不在等待答复，不能修改`)
    current.answer = text
    current.status = "answered"
    saved = true
  })
  if (!saved) return { question, triggered: false, alreadyAnswered: true }

  try {
    const task = await loadTask(question.taskID)
    if (!task) return { question, triggered: false, triggerError: `找不到询问所属的任务：${question.taskID}` }
    await triggerHost(task, formatAnswerTrigger(task, question, text))
    return { question, triggered: true }
  } catch (error) {
    return { question, triggered: false, triggerError: (error as Error).message }
  }
}
