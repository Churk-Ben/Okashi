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

const CONNECT_TIMEOUT_MS = 5000
const REQUEST_TIMEOUT_MS = 5000
const MAX_SCHEDULE_TEXT = 2000
const execFileAsync = promisify(execFile)

/** Miyu 的数据根，默认 ~/.miyu，和 Miyu 自己一样认 MIYU_HOME。 */
export function miyuHome(): string {
  return process.env.MIYU_HOME || join(homedir(), ".miyu")
}

function connectWithTimeout(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path)
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`连 Miyu 核心超时：${path}`))
    }, CONNECT_TIMEOUT_MS)
    socket.once("connect", () => {
      clearTimeout(timer)
      resolve(socket)
    })
    socket.once("error", (error) => {
      clearTimeout(timer)
      reject(new Error(`连不上 Miyu 核心 ${path}：${error.message}`))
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

function withTimeout<T>(promise: Promise<T>, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), REQUEST_TIMEOUT_MS)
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

function remoteError(method: string, error: { message?: unknown; data?: { reason?: unknown } }): Error {
  const reason = typeof error.data?.reason === "string" ? error.data.reason : undefined
  const detail = typeof error.message === "string" ? error.message : "未知错误"
  return new Error(`Miyu ${method} 出错${reason ? `（${reason}）` : ""}：${detail}`)
}

/** 往 Miyu 会话投一句别的 harness（from=okashi）说的话；会话忙时 Miyu 自己会在下一步或下一轮听到。 */
export async function sendMiyuMessage(sessionID: string, text: string, from = "okashi"): Promise<void> {
  const base = miyuHome()
  const socketFile = join(base, "run", "socket")
  const tokenFile = join(base, "run", "token")
  let socketPath: string
  let token: string
  try {
    socketPath = (await readFile(socketFile, "utf8")).trim()
    token = (await readFile(tokenFile, "utf8")).trim()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`找不到 Miyu 核心的注册文件（${socketFile} 或 ${tokenFile}），先确认 Miyu 核心在跑`)
    }
    throw error
  }
  if (!socketPath || !token) throw new Error(`Miyu 核心的注册文件不完整：${socketFile} / ${tokenFile}`)

  const socket = await connectWithTimeout(socketPath)
  const timer = setTimeout(() => socket.destroy(new Error("等 Miyu 核心回应超时")), REQUEST_TIMEOUT_MS * 2)
  const lines = readLines(socket)[Symbol.asyncIterator]()
  try {
    // 同一个 id 在核心那边会按重发处理，所以每个连接用随机前缀。
    const prefix = randomUUID().slice(0, 8)
    const waitResult = async <T>(id: string, method: string): Promise<T> => {
      for (;;) {
        const { value, done } = await withTimeout(lines.next(), `等 Miyu ${method} 回应超时`)
        if (done) throw new Error(`Miyu 核心在 ${method} 时断开了连接`)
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
  } finally {
    clearTimeout(timer)
    socket.end()
    socket.destroy()
  }
}

/** 平台会话（QQ、Telegram 等）不接受 session.send，改用 Miyu 的定时任务在下分钟给会话投一条消息把它叫醒。 */
export async function scheduleMiyuMessage(sessionID: string, text: string): Promise<void> {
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
