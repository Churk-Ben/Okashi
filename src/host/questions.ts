/** 宿主询问门户：先保存问题，再按等待登记决定是否投递唤醒。 */

import { setTimeout as sleep } from "node:timers/promises"
import { clampWait } from "../infra/validation.js"
import { redact, SafeError, safeMessage } from "../infra/safety.js"
import type { SupervisorDelivery } from "../supervisor/api.js"
import { findTask } from "./reports.js"
import { createQuestion, loadQuestion, newQuestion, type Question } from "./store.js"

export interface AskInput {
  /** 要问 supervisor 的具体问题，带上判断需要的最小上下文。 */
  question: string
  /** host 所在的会话 ID；MCP 调用时会自动带上，用来找任务。 */
  hostSessionID?: string
  /** 直接指定任务；不填就按宿主会话找。 */
  task?: string
}

export interface AskResult {
  question: Question
  answer?: string
  waiting: boolean
  /** 投 trigger 失败时的原因；问题已经落盘，可以让门户之后用 okashi_wait 查看。 */
  triggerError?: string
}

export function createQuestions(
  delivery: SupervisorDelivery,
  loadWait: () => Promise<{ wait_seconds: number; max_wait_seconds: number }>,
) {
  /** 等某个询问的答复；取消只结束本次等待，之后仍可凭询问 ID 取回。 */
  async function waitAnswer(questionID: string, waitSeconds?: number, signal?: AbortSignal): Promise<AskResult> {
    const startedAt = Date.now()
    try {
      signal?.throwIfAborted()
      const options = await loadWait()
      const deadline = startedAt + clampWait(waitSeconds, options.wait_seconds, options.max_wait_seconds) * 1000
      for (;;) {
        signal?.throwIfAborted()
        const question = await loadQuestion(questionID)
        signal?.throwIfAborted()
        if (!question) throw new SafeError(`没有这个询问：${questionID}`)
        if (question.status === "answered") return { question, answer: redact(question.answer ?? ""), waiting: false }
        if (question.status === "failed") throw new SafeError("门户未能答复，请核对原询问")
        const remaining = deadline - Date.now()
        if (remaining <= 0) return { question, waiting: true }
        await sleep(Math.min(200, remaining), undefined, { signal })
      }
    } catch (error) {
      if (signal?.aborted) throw new SafeError("本次等待已取消")
      throw error
    }
  }

  async function askSupervisor(input: AskInput): Promise<AskResult> {
    const text = redact(input.question.trim())
    if (!text) throw new SafeError("question 不能是空的")

    const task = await findTask(input)
    if (!task)
      throw new SafeError(
        "找不到对应的 Okashi 任务：确认这是 supervisor 通过 okashi_delegate 转来的活，或者直接给 task",
      )
    if (!task.supervisorSession)
      throw new SafeError(
        "这个任务没记下 supervisor 父会话：请 supervisor 调 okashi_delegate 时带上 supervisor_session",
      )

    const question = newQuestion(task.id, task.supervisorSession, text)
    await createQuestion(question)

    let triggerError: string | undefined
    // 门户正在 okashi_wait 里等时，由等待方直接带回询问，避免重复唤醒。
    if (task.waitingSince === undefined) {
      try {
        await delivery.deliverQuestion({
          sessionID: task.supervisorSession,
          taskID: task.id,
          title: redact(task.title),
          questionID: question.id,
          question: question.question,
        })
      } catch (error) {
        triggerError = safeMessage(error)
      }
    }

    return { question, waiting: true, triggerError }
  }

  return { askSupervisor, waitAnswer }
}
