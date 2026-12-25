/** 只聚合本轮宿主所派会话的助手正文，消息身份不明时不猜测最终答案。 */

import { WorkerExecutionError } from "../api.js"
import { isRecord } from "./options.js"

export class ReplyText {
  private readonly seen = new Set<string>()
  private current?: string
  private anonymous = 0
  private text = ""

  add(chunk: Record<string, unknown>): void {
    if (!isRecord(chunk.content) || typeof chunk.content.type !== "string") this.invalid()
    const id = chunk.messageId
    if (id === undefined || id === null) {
      if (this.seen.size || ++this.anonymous !== 1) this.invalid()
    } else {
      if (typeof id !== "string" || !id.trim() || this.anonymous) this.invalid()
      if (id !== this.current) {
        if (this.seen.has(id)) this.invalid()
        this.seen.add(id)
        this.current = id
        this.text = ""
      }
    }
    if (chunk.content.type === "text") {
      if (typeof chunk.content.text !== "string") this.invalid()
      this.text += chunk.content.text
    }
  }

  result(): string {
    const text = this.text.trim()
    if (!text) throw new WorkerExecutionError("ACP 本轮没有可交付的助手正文，请核对原会话")
    return text
  }

  private invalid(): never {
    throw new WorkerExecutionError("ACP 助手回复的消息边界无法确认，请核对原会话；不会拼接或借用其他消息")
  }
}
