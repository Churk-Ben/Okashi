/** Miyu 私有客户端：按行协议连接本机核心，向指定会话投递 trigger，并提供平台会话的定时投递。 */

import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { createConnection, type Socket } from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { packageVersion } from "../infra/package.js"
import { SafeError } from "../infra/safety.js"

const CONNECT_TIMEOUT_MS = 5000
const REQUEST_TIMEOUT_MS = 5000
const MAX_SCHEDULE_TEXT = 2000
const execFileAsync = promisify(execFile)

/** 仅表示远端 session.send 明确报告平台会话限制，不携带远端原文。 */
export class MiyuPlatformSessionError extends SafeError {
  constructor() {
    super("Miyu 平台会话不支持直接投递，需要改用定时消息")
  }
}

function errorCode(error: unknown): unknown {
  return error && typeof error === "object" && "code" in error ? error.code : undefined
}

function connectionError(error: unknown): SafeError {
  const code = errorCode(error)
  if (code === "EACCES" || code === "EPERM") return new SafeError("访问 Miyu 核心连接被拒绝，请核对本机连接权限")
  return new SafeError("连不上 Miyu 核心，请核对核心状态与本机连接设置")
}

/** Miyu 的数据根，默认 ~/.miyu，和 Miyu 自己一样认 MIYU_HOME。 */
export function miyuHome(): string {
  return process.env.MIYU_HOME || join(homedir(), ".miyu")
}

function connectWithTimeout(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    let socket: Socket
    try {
      socket = createConnection(path)
    } catch (error) {
      reject(connectionError(error))
      return
    }
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new SafeError("连接 Miyu 核心超时，请核对核心状态与本机连接设置"))
    }, CONNECT_TIMEOUT_MS)
    socket.once("connect", () => {
      clearTimeout(timer)
      resolve(socket)
    })
    socket.once("error", (error) => {
      clearTimeout(timer)
      reject(connectionError(error))
    })
  })
}

async function* readLines(socket: Socket): AsyncGenerator<string> {
  socket.setEncoding("utf8")
  let buffer = ""
  for await (const chunk of socket) {
    buffer += chunk
    let index = buffer.indexOf("\n")
    while (index >= 0) {
      let line = buffer.slice(0, index)
      if (line.endsWith("\r")) line = line.slice(0, -1)
      buffer = buffer.slice(index + 1)
      yield line
      index = buffer.indexOf("\n")
    }
  }
}

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new SafeError("等待 Miyu 核心回应超时，请先核对消息投递结果")),
      REQUEST_TIMEOUT_MS,
    )
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function remoteError(method: "hello" | "session.send", error: unknown): SafeError {
  const fields = error && typeof error === "object" ? (error as { message?: unknown; data?: unknown }) : undefined
  const detail = typeof fields?.message === "string" ? fields.message : ""
  const data = fields?.data
  const reason = data && typeof data === "object" && "reason" in data ? data.reason : undefined
  // 结构化标记和平台限制文案仅用于分类，不保留或回显原文。
  const platform = /平台会话不能直接发消息|venue_session/
  if (method === "session.send" && (platform.test(detail) || (typeof reason === "string" && platform.test(reason))))
    return new MiyuPlatformSessionError()
  if (method === "hello") return new SafeError("Miyu 核心握手失败，请核对核心状态与连接授权")
  return new SafeError("Miyu 会话消息投递失败，请先核对门户会话与投递结果")
}

/** 往 Miyu 会话投一句别的 harness（from=okashi）说的话；会话忙时 Miyu 自己会在下一步或下一轮听到。 */
export async function sendMiyuMessage(sessionID: string, text: string, from = "okashi"): Promise<void> {
  let socketPath: string
  let token: string
  try {
    const base = miyuHome()
    socketPath = (await readFile(join(base, "run", "socket"), "utf8")).trim()
    token = (await readFile(join(base, "run", "token"), "utf8")).trim()
  } catch (error) {
    const code = errorCode(error)
    if (code === "ENOENT") throw new SafeError("找不到 Miyu 核心注册信息，请确认 Miyu 核心已启动")
    if (code === "EACCES" || code === "EPERM") throw new SafeError("无法读取 Miyu 核心注册信息，请核对本机文件访问权限")
    throw new SafeError("读取 Miyu 核心注册信息失败，请核对核心状态与本机配置")
  }
  if (!socketPath || !token) throw new SafeError("Miyu 核心注册信息不完整，请核对核心状态")

  const socket = await connectWithTimeout(socketPath)
  const timer = setTimeout(
    () => socket.destroy(new SafeError("等待 Miyu 核心回应超时，请先核对消息投递结果")),
    REQUEST_TIMEOUT_MS * 2,
  )
  const lines = readLines(socket)[Symbol.asyncIterator]()
  try {
    // 同一个 id 在核心那边会按重发处理，所以每个连接用随机前缀。
    const prefix = randomUUID().slice(0, 8)
    const waitResult = async <T>(id: string, method: "hello" | "session.send"): Promise<T> => {
      for (;;) {
        const { value, done } = await withTimeout(lines.next())
        if (done) throw new SafeError("Miyu 核心提前断开连接，请先核对消息投递结果")
        const line = value.trim()
        if (!line) continue
        let message: { id?: unknown; result?: T; error?: { message?: unknown; data?: { reason?: unknown } } }
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        if (message.id !== id) continue
        if (message.error) throw remoteError(method, message.error)
        return message.result as T
      }
    }

    const helloID = `${prefix}-hello`
    socket.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: helloID,
        method: "hello",
        params: {
          protocol: [1, 1],
          head: { kind: "okashi", version: packageVersion },
          locale: "zh-CN",
          token,
        },
      }) + "\n",
    )
    await waitResult(helloID, "hello")

    const sendID = `${prefix}-send`
    socket.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: sendID,
        method: "session.send",
        params: { session: sessionID, text, from },
      }) + "\n",
    )
    await waitResult(sendID, "session.send")
  } catch (error) {
    if (error instanceof SafeError) throw error
    throw new SafeError("Miyu 核心通信失败，请先核对消息投递结果")
  } finally {
    clearTimeout(timer)
    try {
      socket.end()
      socket.destroy()
    } catch {
      throw new SafeError("Miyu 连接收尾失败，请先核对消息投递结果")
    }
  }
}

/** 平台会话（QQ、Telegram 等）不接受 session.send，改用 Miyu 的定时任务在下分钟给会话投一条消息把它叫醒。 */
export async function scheduleMiyuMessage(sessionID: string, text: string): Promise<void> {
  try {
    const at = scheduleAt(new Date(Date.now() + 60_000))
    // 整个消息要作为一个命令行参数传给 miyu，不能超过系统的参数长度上限；完整内容已经落盘，可让门户自己用 Okashi 工具取。
    const body =
      text.length > MAX_SCHEDULE_TEXT
        ? `${text.slice(0, MAX_SCHEDULE_TEXT)}\n\n（内容过长已截断，完整内容已落盘，请用 Okashi 工具查看。）`
        : text
    await execFileAsync(miyuBin(), ["schedule", "add", "--session", sessionID, "--at", at, body], {
      timeout: 10_000,
      windowsHide: true,
    })
  } catch (error) {
    const code = errorCode(error)
    if (code === "ENOENT") throw new SafeError("Miyu 定时投递程序不可用，请核对本地安装")
    if (code === "EACCES" || code === "EPERM") throw new SafeError("Miyu 定时投递程序访问被拒绝，请核对本机执行权限")
    if (code === "ETIMEDOUT" || (error && typeof error === "object" && "killed" in error && error.killed === true))
      throw new SafeError("Miyu 定时消息投递超时或被中止，结果未确认，请先核对门户会话")
    throw new SafeError("Miyu 定时消息投递失败，结果未确认，请先核对门户会话")
  }
}

function scheduleAt(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function miyuBin(): string {
  if (process.env.MIYU_BIN) return process.env.MIYU_BIN
  if (process.platform === "win32") {
    const exe = join(homedir(), "AppData", "Local", "Programs", "Miyu", "current", "miyu.exe")
    if (existsSync(exe)) return exe
  }
  return "miyu"
}
