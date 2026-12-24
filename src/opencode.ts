/** OpenCode 后台服务的 HTTP 客户端：建会话、发消息、等空闲、读消息。 */

import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { loadConfig, parseModelRef } from "./config.js"

export interface ServiceInfo {
  url: string
  password?: string
}

export interface MessagePart {
  type: string
  text?: string
}

export interface OpenCodeMessage {
  id: string
  type: string
  time?: { created?: number; updated?: number; completed?: number }
  content?: MessagePart[] | string
  text?: string
}

/** OpenCode 后台服务的注册文件：OKASHI_OC_SERVICE → 配置里的 host_agent.service_file → XDG 状态目录。 */
export function serviceFile(configured = ""): string {
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return process.env.OKASHI_OC_SERVICE || configured || join(state, "opencode", "service.json")
}

export async function findService(configured = ""): Promise<ServiceInfo> {
  const file = serviceFile(configured)
  let raw: string
  try {
    raw = await readFile(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error(`找不到 OpenCode 后台服务注册文件 ${file}，先确认 OpenCode 在跑`)
    throw error
  }
  const info = JSON.parse(raw) as { url?: unknown; password?: unknown }
  if (typeof info.url !== "string") throw new Error(`OpenCode 服务注册文件里没有 url：${file}`)
  return { url: info.url, password: typeof info.password === "string" ? info.password : undefined }
}

/** 一条消息里的正文：只取 text 部分，跳过 reasoning 之类的块。 */
export function messageText(message: OpenCodeMessage): string {
  if (typeof message.content === "string") return message.content
  if (!Array.isArray(message.content)) return typeof message.text === "string" ? message.text : ""
  return message.content
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim()
}

/** 从新到旧的消息里，找 since 之后最新的那条有正文的助手回复。 */
export function latestReply(messages: OpenCodeMessage[], since: number): string | undefined {
  for (const message of messages) {
    if (message.type !== "assistant") continue
    const created = message.time?.created ?? 0
    if (created < since) break
    const text = messageText(message)
    if (text) return text
  }
  return undefined
}

export class OpenCode {
  constructor(
    private readonly service: ServiceInfo,
    private readonly hostOptions: { agent?: string; model?: { providerID: string; id: string; variant?: string } } = {},
  ) {}

  static async connect(): Promise<OpenCode> {
    const { host_agent: host } = await loadConfig()
    return new OpenCode(await findService(host.service_file), {
      agent: host.opencode.agent || undefined,
      model: parseModelRef(host.opencode.model),
    })
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json" }
    if (this.service.password !== undefined)
      headers.authorization = `Basic ${Buffer.from(`opencode:${this.service.password}`).toString("base64")}`
    return headers
  }

  private async call(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    const url = new URL(path, this.service.url)
    let response: Response
    try {
      response = await fetch(url, {
        method,
        headers: this.headers(),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      })
    } catch (error) {
      if (signal?.aborted) throw error
      throw new Error(`连不上 OpenCode 服务 ${this.service.url}：${(error as Error).message}`)
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => "")
      throw new Error(`OpenCode ${method} ${path} 返回 ${response.status}：${detail.slice(0, 300)}`)
    }
    return response
  }

  async createSession(directory: string, title?: string): Promise<string> {
    const body: Record<string, unknown> = { location: { directory } }
    if (title) body.title = title
    if (this.hostOptions.agent) body.agent = this.hostOptions.agent
    if (this.hostOptions.model) body.model = this.hostOptions.model
    const data = (await (await this.call("POST", "/api/session", body)).json()) as { data: { id: string } }
    return data.data.id
  }

  async getSession(sessionID: string): Promise<{ id: string; time?: { busy?: number; idle?: number } }> {
    const data = (await (await this.call("GET", `/api/session/${encodeURIComponent(sessionID)}`)).json()) as {
      data: { id: string; time?: { busy?: number; idle?: number } }
    }
    return data.data
  }

  async prompt(sessionID: string, text: string): Promise<void> {
    await this.call("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, { text })
  }

  /** 长轮询直到会话空闲（204）；超时就抛 AbortError，让调用方自己决定还等不等。 */
  async waitIdle(sessionID: string, timeoutMs: number): Promise<void> {
    await this.call(
      "POST",
      `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`,
      undefined,
      AbortSignal.timeout(Math.max(1, timeoutMs)),
    )
  }

  async messages(sessionID: string, limit = 20): Promise<OpenCodeMessage[]> {
    const data = (await (
      await this.call("GET", `/api/session/${encodeURIComponent(sessionID)}/message?order=desc&limit=${limit}`)
    ).json()) as { data: OpenCodeMessage[] }
    return data.data
  }
}
