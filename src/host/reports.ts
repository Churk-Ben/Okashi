/** 宿主汇报：先更新任务记录，再通过注入接口投递门户消息。 */

import type { SupervisorDelivery } from "../supervisor/api.js"
import { redact, SafeError, safeMessage } from "../infra/safety.js"
import { appendReply, lastSupervisorIndex, listTasks, loadTask, updateTask, type Task } from "./store.js"

export interface ReportInput {
  /** 给门户的汇报：完成了什么、改动或证据、遗留风险和需要决定的事。 */
  message: string
  /** 直接指定任务；不填就按宿主会话找。 */
  task?: string
  /** host 所在的会话 ID；MCP 调用时会自动带上，用来找任务。 */
  hostSessionID?: string
}

export interface ReportResult {
  task: Task
  delivered: boolean
  /** 落盘时匹配到本轮有效等待，不表示门户已经取回。 */
  waiterMatched?: boolean
  error?: string
}

/** 显式任务优先，否则只按本次调用的宿主会话查找。 */
export async function findTask(input: { task?: string; hostSessionID?: string }): Promise<Task | undefined> {
  if (input.task) return loadTask(input.task)
  if (input.hostSessionID) return (await listTasks()).find((item) => item.sessionID === input.hostSessionID)
  return undefined
}

export function createReporter(delivery: SupervisorDelivery) {
  /** 消息先落盘；匹配到本轮有效等待时交由等待方取回，否则尝试唤醒。 */
  return async function reportToSupervisor(input: ReportInput): Promise<ReportResult> {
    const message = redact(input.message.trim())
    if (!message) throw new SafeError("message 不能是空的")
    const found = await findTask(input)
    if (!found) {
      throw new SafeError("找不到对应的 Okashi 任务：确认这是门户通过 okashi_delegate 转来的活，或者直接给 task")
    }
    let waiterMatched = false
    const task = await updateTask(found.id, (current) => {
      if (lastSupervisorIndex(current) !== lastSupervisorIndex(found))
        throw new SafeError("任务已续接，请核对当前轮次后再汇报")
      waiterMatched = appendReply(current, message, "report")
    })
    if (waiterMatched) return { task, delivered: false, waiterMatched: true }
    try {
      if (!task.supervisorSession) {
        throw new SafeError(
          "这个任务没记下 supervisor 父会话：请门户调 okashi_delegate 时带上 supervisor_session，宿主的消息才能自动唤醒门户",
        )
      }
      await delivery.deliverReport({
        sessionID: task.supervisorSession,
        taskID: task.id,
        title: redact(task.title),
        message,
      })
      return { task, delivered: true }
    } catch (error) {
      return { task, delivered: false, error: safeMessage(error) }
    }
  }
}
