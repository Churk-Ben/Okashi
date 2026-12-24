/** host 问 supervisor 小决策：问题记成询问，正在等这个任务的 supervisor 转达会提前把它带回去；supervisor 答完写回询问记录。 */

import { clampWait, loadConfig } from "./config.js"
import { listTasks, loadQuestion, loadTask, newQuestion, saveQuestion, type Question, type Task } from "./store.js"

export interface AskInput {
  /** 要问 supervisor 的具体问题，带上判断需要的最小上下文。 */
  question: string
  /** host 所在的 OpenCode 会话 ID；MCP 调用时会自动带上，用来找任务。 */
  opencodeSession?: string
  /** 直接指定任务；不填就按 OpenCode 会话找。 */
  task?: string
  /** 这次最多同步等多少秒，默认看 supervisor_agent.ask_wait_seconds。 */
  waitSeconds?: number
}

export interface AskResult {
  question: Question
  answer?: string
  waiting: boolean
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

  let task: Task | undefined
  if (input.task) task = await loadTask(input.task)
  else if (input.opencodeSession) task = (await listTasks()).find((item) => item.sessionID === input.opencodeSession)
  if (!task)
    throw new Error("找不到对应的 Okashi 任务：确认这是 supervisor 通过 okashi_delegate 转来的活，或者直接给 task")
  if (!task.supervisorSession)
    throw new Error("这个任务没记下 supervisor 父会话：请 supervisor 调 okashi_delegate 时带上 supervisor_session")
  if (task.waitingSince === undefined)
    throw new Error(
      "supervisor 现在没在等这个任务的转达（不在 okashi_delegate / okashi_wait 的等待里），没法直接问；把问题写进你的汇报，或者等 supervisor 再来问时再说",
    )

  const question = newQuestion(task.id, task.supervisorSession, text)
  await saveQuestion(question)
  const supervisor = (await loadConfig()).supervisor_agent
  return poll(
    question.id,
    clampWait(input.waitSeconds, supervisor.ask_wait_seconds, supervisor.max_wait_seconds) * 1000,
  )
}

/** 继续等某个询问的答复。 */
export async function waitAnswer(questionID: string, waitSeconds?: number): Promise<AskResult> {
  const supervisor = (await loadConfig()).supervisor_agent
  return poll(questionID, clampWait(waitSeconds, supervisor.wait_seconds, supervisor.max_wait_seconds) * 1000)
}

export function answerQuestion(questionID: string, answer: string): Promise<Question> {
  const text = answer.trim()
  if (!text) return Promise.reject(new Error("answer 不能是空的"))
  return loadQuestion(questionID).then(async (question) => {
    if (!question) throw new Error(`没有这个询问：${questionID}`)
    question.answer = text
    question.status = "answered"
    await saveQuestion(question)
    return question
  })
}
