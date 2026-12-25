/** 单轮独占的 stdio 子进程；只继承启动所需环境，清理只作用于本次子进程。 */

import type { AnyMessage, Stream } from "@agentclientprotocol/sdk"
import { spawn } from "node:child_process"
import { Readable, Writable } from "node:stream"
import type { AgentProfile } from "../api.js"

export async function within<T>(promise: Promise<T>, milliseconds: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), milliseconds)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function environment(): NodeJS.ProcessEnv {
  const allowed = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR"])
  const env: NodeJS.ProcessEnv = {}
  for (const key of Object.keys(process.env)) {
    if (allowed.has(key.toUpperCase())) env[key] = process.env[key]
  }
  return env
}

export function startProcess(profile: AgentProfile, directory: string, failed: () => void) {
  const child = spawn(profile.command, profile.args, {
    cwd: directory,
    env: environment(),
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  })
  let closing = false
  let closed = false
  let exited = false
  let complete!: () => void
  const completion = new Promise<true>((resolve) => {
    complete = () => resolve(true)
  })
  const fault = () => {
    if (!closing) failed()
  }
  child.on("error", fault)
  child.once("exit", () => {
    exited = true
    fault()
  })
  child.once("close", () => {
    closed = true
    complete()
  })
  child.stdin.on("error", fault)
  child.stdout.on("error", fault)
  child.stdout.once("end", fault)
  child.stderr.on("error", fault)
  // 持续排空 stderr，不保存或转发可能含命令、认证信息的内容。
  child.stderr.resume()

  return {
    output: Writable.toWeb(child.stdin),
    input: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    beginClose() {
      closing = true
    },
    async close(): Promise<boolean> {
      closing = true
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
      if (closed) return true
      try {
        if (!exited) child.kill("SIGTERM")
      } catch {
        // 仍以 close 回执判断资源是否释放，不根据 kill 的返回值推断。
      }
      if (await within(completion, 500)) return true
      try {
        if (!exited) child.kill("SIGKILL")
      } catch {
        // 只操作当前 ChildProcess，不按名称、全局 PID 或进程组清理。
      }
      return (await within(completion, 500)) === true
    },
  }
}

/** 未知响应 ID 可能进入 SDK 诊断；在交付 SDK 前拒绝，不输出对端内容。 */
export function checkedStream(stream: Stream, failed: () => void): Stream {
  const pending = new Set<unknown>()
  return {
    writable: new WritableStream<AnyMessage>({
      async write(message) {
        if ("method" in message && "id" in message) pending.add(message.id)
        const writer = stream.writable.getWriter()
        try {
          await writer.write(message)
        } finally {
          writer.releaseLock()
        }
      },
    }),
    readable: stream.readable.pipeThrough(
      new TransformStream<AnyMessage, AnyMessage>({
        transform(message, controller) {
          if (!("method" in message) && "id" in message && !pending.delete(message.id)) {
            failed()
            return
          }
          controller.enqueue(message)
        },
      }),
    ),
  }
}
