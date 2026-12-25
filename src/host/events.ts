/** 按任务内的轮次和事件位置读取回话、询问。游标不消费事件，不依赖进程内状态。 */
import { SafeError } from "../infra/safety.js"
import { lastSupervisorIndex, listQuestions, type Question, type Task } from "./store.js"

interface TaskEvent {
  cursor: string
  event?: number
  at: number
  question?: Question
  reply?: string
  replySource?: "report" | "native"
}

export async function readEvent(task: Task, after?: string) {
  const turn = lastSupervisorIndex(task)
  const since = task.turns[turn]?.at ?? task.createdAt
  const prefix = `${task.id}:${turn}:`
  const start = prefix + "start"
  const events: TaskEvent[] = []
  for (let index = turn + 1; index < task.turns.length; index++) {
    const item = task.turns[index]
    if (item.role === "host")
      events.push({
        cursor: prefix + index,
        event: item.event,
        at: item.at,
        reply: item.text,
        replySource: item.replySource,
      })
  }
  for (const question of await listQuestions()) {
    if (question.taskID !== task.id) continue
    if (question.turn !== undefined ? question.turn !== turn : question.createdAt < since) continue
    if (question.event !== undefined && question.event > (task.event ?? 0)) continue
    events.push({ cursor: prefix + question.id, event: question.event, at: question.createdAt, question })
  }
  // 老记录没有序号，按创建时间合并，时间相同保持回话原序，并按询问 ID 确定顺序。
  events.sort((a, b) => {
    if (a.event !== undefined || b.event !== undefined) return (a.event ?? 0) - (b.event ?? 0)
    return a.at - b.at || (a.question?.id ?? "").localeCompare(b.question?.id ?? "")
  })
  let next: TaskEvent | undefined
  if (after === undefined) {
    next =
      events.find((item) => item.question?.status === "waiting") ??
      events.find((item) => item.replySource === "report") ??
      events.find((item) => item.reply !== undefined)
  } else {
    const index = after === start ? -1 : events.findIndex((item) => item.cursor === after)
    if (index < 0 && after !== start) throw new SafeError("游标与当前任务或轮次不匹配，请不带 after 重新查看")
    next = events.slice(index + 1).find((item) => !item.question || item.question.status === "waiting")
  }
  return {
    cursor: next?.cursor ?? after ?? start,
    question: next?.question,
    reply: next?.reply,
    replySource: next?.replySource,
  }
}
