/** OpenCode 助手消息没有父输入 ID。只在相邻 idle 边界之间核对单一输入的执行结果。 */
import { redact } from "../infra/safety.js"
import { messageText, type OpenCodeMessage } from "./session.js"

export type NativeResult =
  { execution: "succeeded"; reply: string } | { execution: "failed" | "interrupted" | "unconfirmed" }

function completed({ time }: OpenCodeMessage): boolean {
  const { created, completed } = time ?? {}
  return (
    typeof created === "number" &&
    typeof completed === "number" &&
    Number.isFinite(created) &&
    Number.isFinite(completed) &&
    completed >= created
  )
}

/** 从新到旧读取；找到输入后还要读到上一条 idle 或历史起点，排除同段更早的输入。 */
export async function nativeResult(
  messages: AsyncIterable<OpenCodeMessage>,
  inputID: string,
): Promise<NativeResult | undefined> {
  let idle: OpenCodeMessage | undefined
  let last: OpenCodeMessage | undefined
  let matched = false
  let ambiguous = false
  let incomplete = false
  for await (const message of messages) {
    if (message.type === "idle") {
      if (matched) break
      idle = message
      last = undefined
      ambiguous = false
      incomplete = false
      continue
    }
    if (message.type === "user" && message.id === inputID && !matched) {
      matched = true
      continue
    }
    if (message.type === "system") continue
    if (message.type !== "assistant" || matched) {
      ambiguous = true
      continue
    }
    // 较早的工具步骤可以有说明文字，不能回退取它们作为最终回话。
    if (message.error !== undefined || !completed(message) || message.finish !== (last ? "tool-calls" : "stop"))
      incomplete = true
    last ??= message
  }
  // 输入还可能在收件箱中，不能据此判定拒绝或失败。
  if (!matched) return
  if (ambiguous || !idle) return { execution: "unconfirmed" }
  if (idle.outcome === "failed" || idle.outcome === "interrupted") return { execution: idle.outcome }
  if (idle.outcome !== "succeeded" || idle.error !== undefined || !last || incomplete)
    return { execution: "unconfirmed" }
  const reply = messageText(last)
  return reply ? { execution: "succeeded", reply: redact(reply) } : { execution: "unconfirmed" }
}
