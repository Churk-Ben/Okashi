/** 门户投递：格式化宿主汇报和提问，平台会话拒绝直发时回退到 Miyu 定时任务。 */

import type { SupervisorDelivery } from "./api.js"
import { scheduleMiyuMessage, sendMiyuMessage } from "./client.js"

/** 缺少父会话时拒绝投递；仅平台会话的直发限制允许回退。 */
async function deliver(sessionID: string, text: string): Promise<void> {
  if (!sessionID) {
    throw new Error(
      "这个任务没记下 supervisor 父会话：请门户调 okashi_delegate 时带上 supervisor_session，宿主的消息才能自动唤醒门户",
    )
  }
  try {
    await sendMiyuMessage(sessionID, text)
  } catch (error) {
    // QQ、Telegram 这类平台会话不让 session.send 直接发消息，改投一条 Miyu 定时任务把会话叫醒。
    if (/平台会话不能直接发消息|venue_session/.test((error as Error).message)) {
      await scheduleMiyuMessage(sessionID, text)
      return
    }
    throw error
  }
}

export const supervisorDelivery: SupervisorDelivery = {
  async deliverReport({ sessionID, taskID, title, message }) {
    const text =
      `Okashi 任务 ${taskID}《${title}》的宿主汇报：\n\n${message}\n\n` +
      `（这是 Okashi 自动转达，不是用户新发的消息。需要继续转达用 okashi_delegate 并带上 task: "${taskID}"；` +
      "如果在聊天平台会话里且不该回复用户，请用该平台的 skip_reply 工具保持安静。）"
    await deliver(sessionID, text)
  },

  async deliverQuestion({ sessionID, taskID, title, questionID, question }) {
    const text =
      `Okashi 任务 ${taskID}《${title}》里，宿主在等门户回答（询问 ${questionID}）：\n\n${question}\n\n` +
      `请用 okashi_answer 回答：question: "${questionID}", answer: "你的答复"。` +
      "（这是 Okashi 自动转达，不是用户新发的消息；如果在聊天平台会话里且不该回复用户，请用该平台的 skip_reply 工具保持安静。）"
    await deliver(sessionID, text)
  },
}
