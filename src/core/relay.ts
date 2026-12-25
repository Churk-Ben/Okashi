/** 门户 ↔ 宿主的事件转达：消息先落盘进任务或询问记录，再用 Miyu / OpenCode 现有的会话接口投 trigger，不阻塞当前会话。 */

import { scheduleMiyuMessage, sendMiyuMessage } from "./miyu.js"
import { OpenCode } from "./opencode.js"
import { listTasks, loadTask, updateTask, type Question, type Task } from "../host/store.js"

export interface ReportInput {
  /** 给门户的汇报：完成了什么、改动或证据、遗留风险和需要决定的事。 */
  message: string
  /** 直接指定任务；不填就按 OpenCode 会话找。 */
  task?: string
  /** host 所在的 OpenCode 会话 ID；MCP 调用时会自动带上，用来找任务。 */
  opencodeSession?: string
}

export interface ReportResult {
  task: Task
  delivered: boolean
  error?: string
}

export async function findTask(input: { task?: string; opencodeSession?: string }): Promise<Task | undefined> {
  if (input.task) return loadTask(input.task)
  if (input.opencodeSession) return (await listTasks()).find((item) => item.sessionID === input.opencodeSession)
  return undefined
}

/** 往派活的门户会话投一条 trigger；没有记下父会话就报错，让调用方提示用户补 supervisor_session。 */
export async function triggerSupervisor(task: Task, text: string): Promise<void> {
  if (!task.supervisorSession) {
    throw new Error(
      "这个任务没记下 supervisor 父会话：请门户调 okashi_delegate 时带上 supervisor_session，宿主的消息才能自动唤醒门户",
    )
  }
  try {
    await sendMiyuMessage(task.supervisorSession, text)
  } catch (error) {
    // QQ、Telegram 这类平台会话不让 session.send 直接发消息，改投一条 Miyu 定时任务把会话叫醒。
    if (/平台会话不能直接发消息|venue_session/.test((error as Error).message)) {
      await scheduleMiyuMessage(task.supervisorSession, text)
      return
    }
    throw error
  }
}

/** 往任务绑定的宿主 OpenCode 会话投一条 trigger；OpenCode 会立即收下，忙时在下一步或下一轮交给宿主。 */
export async function triggerHost(task: Pick<Task, "sessionID">, text: string): Promise<void> {
  const oc = await OpenCode.connect()
  await oc.prompt(task.sessionID, text)
}

export function formatReportTrigger(task: Task, message: string): string {
  return (
    `Okashi 任务 ${task.id}《${task.title}》的宿主汇报：\n\n${message}\n\n` +
    `（这是 Okashi 自动转达，不是用户新发的消息。需要继续转达用 okashi_delegate 并带上 task: "${task.id}"；` +
    "如果在聊天平台会话里且不该回复用户，请用该平台的 skip_reply 工具保持安静。）"
  )
}

export function formatQuestionTrigger(task: Task, question: Question): string {
  return (
    `Okashi 任务 ${task.id}《${task.title}》里，宿主在等门户回答（询问 ${question.id}）：\n\n${question.question}\n\n` +
    `请用 okashi_answer 回答：question: "${question.id}", answer: "你的答复"。` +
    "（这是 Okashi 自动转达，不是用户新发的消息；如果在聊天平台会话里且不该回复用户，请用该平台的 skip_reply 工具保持安静。）"
  )
}

export function formatAnswerTrigger(task: Task, question: Question, answer: string): string {
  return (
    `Okashi 任务 ${task.id}《${task.title}》里，门户已答复询问 ${question.id}：\n\n${answer}\n\n` +
    "（这是 Okashi 自动转达；请按答复继续，并把进展或结果用 supervisor_report 发回门户。）"
  )
}

/** 宿主把进展/结果发给门户：先记进任务，再往门户会话投 trigger（门户正在同步等时由等待那边直接带回）。 */
export async function reportToSupervisor(input: ReportInput): Promise<ReportResult> {
  const message = input.message.trim()
  if (!message) throw new Error("message 不能是空的")
  const found = await findTask(input)
  if (!found) {
    throw new Error("找不到对应的 Okashi 任务：确认这是门户通过 okashi_delegate 转来的活，或者直接给 task")
  }
  const task = await updateTask(found.id, (current) => {
    current.turns.push({ role: "host", text: message, at: Date.now() })
    current.status = "replied"
  })
  if (task.waitingSince !== undefined) return { task, delivered: true }
  try {
    await triggerSupervisor(task, formatReportTrigger(task, message))
    return { task, delivered: true }
  } catch (error) {
    return { task, delivered: false, error: (error as Error).message }
  }
}
