/** OpenCode 后台服务的 HTTP 客户端：建会话、发消息、等空闲、读消息。 */

import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { loadConfig } from "../entrypoints/config.js"
import { parseModelRef } from "../host/config.js"

export interface ServiceInfo {
  url: string
  password?: string
}

export interface MessagePart {
  type: string
  text?: string
}

export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

interface OpenCodeOptions {
  agent?: string
  model?: ModelRef
}

export interface OpenCodeSession extends OpenCodeOptions {
  id: string
  parentID?: string
  location?: { directory: string }
  metadata?: Record<string, unknown>
  revert?: unknown
  outcome?: string
  time?: { busy?: number; idle?: number; archived?: number }
}

export interface OpenCodeMessage {
  id: string
  type: string
  time?: { created?: number; updated?: number; completed?: number }
  content?: MessagePart[] | string
  text?: string
  metadata?: Record<string, unknown>
  agent?: string
  model?: ModelRef
  finish?: string
  outcome?: string
  error?: { type?: string; status?: number }
}

export interface OpenCodeInbox {
  id: string
  sessionID: string
  type: string
  payload?: { text?: string; metadata?: Record<string, unknown> }
}

export interface OpenCodeMessagePage {
  data: OpenCodeMessage[]
  cursor?: { next?: string | null; previous?: string | null }
}

/** HTTP 状态和结构化错误类型供调用方分类；不保留服务返回的正文。 */
export class OpenCodeRequestError extends Error {
  constructor(
    readonly status: number,
    readonly errorType?: string,
  ) {
    super(`OpenCode 请求失败（HTTP ${status}）`)
  }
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
    private readonly sessionOptions: OpenCodeOptions = {},
  ) {}

  /** 显式传选项时仅复用服务发现，不继承宿主的 agent 或 model。 */
  static async connect(options?: OpenCodeOptions): Promise<OpenCode> {
    const { host_agent: host } = await loadConfig()
    return new OpenCode(
      await findService(host.service_file),
      options ?? { agent: host.opencode.agent || undefined, model: parseModelRef(host.opencode.model) },
    )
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
      const detail = (await response.json().catch(() => undefined)) as { _tag?: unknown } | undefined
      throw new OpenCodeRequestError(response.status, typeof detail?._tag === "string" ? detail._tag : undefined)
    }
    return response
  }

  async createSession(
    directory: string,
    title?: string,
    request: { signal?: AbortSignal; metadata?: Record<string, unknown> } = {},
  ): Promise<string> {
    const body: Record<string, unknown> = { location: { directory } }
    if (title) body.title = title
    if (this.sessionOptions.agent) body.agent = this.sessionOptions.agent
    if (this.sessionOptions.model) body.model = this.sessionOptions.model
    if (request.metadata) body.metadata = request.metadata
    const data = (await (await this.call("POST", "/api/session", body, request.signal)).json()) as {
      data: { id: string }
    }
    return data.data.id
  }

  async getSession(sessionID: string, signal?: AbortSignal): Promise<OpenCodeSession> {
    const data = (await (
      await this.call("GET", `/api/session/${encodeURIComponent(sessionID)}`, undefined, signal)
    ).json()) as {
      data: OpenCodeSession
    }
    return data.data
  }

  async prompt(sessionID: string, text: string): Promise<void> {
    await this.call("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, { text })
  }

  /** 保留自定输入 ID，以便在消息投递和网络结果不明时核对同一轮。 */
  async enqueuePrompt(
    sessionID: string,
    input: { id: string; text: string; metadata: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<OpenCodeInbox> {
    const data = (await (
      await this.call("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, input, signal)
    ).json()) as { data: OpenCodeInbox }
    return data.data
  }

  /** 长轮询直到空闲（204）；超时或取消只结束等待，不代表原生执行已经中止。 */
  async waitIdle(sessionID: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const timeout = AbortSignal.timeout(Math.max(1, timeoutMs))
    await this.call(
      "POST",
      `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`,
      undefined,
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    )
  }

  async messages(sessionID: string, limit = 20): Promise<OpenCodeMessage[]> {
    return (await this.messagePage(sessionID, { limit })).data
  }

  async messagePage(
    sessionID: string,
    options: { cursor?: string; signal?: AbortSignal; limit?: number } = {},
  ): Promise<OpenCodeMessagePage> {
    const query = new URLSearchParams({ limit: String(options.limit ?? 100) })
    if (options.cursor) query.set("cursor", options.cursor)
    else query.set("order", "desc")
    return (await (
      await this.call(
        "GET",
        `/api/session/${encodeURIComponent(sessionID)}/message?${query}`,
        undefined,
        options.signal,
      )
    ).json()) as Promise<OpenCodeMessagePage>
  }

  async activeSessions(signal?: AbortSignal): Promise<Record<string, { type: "running" }>> {
    const data = (await (await this.call("GET", "/api/session/active", undefined, signal)).json()) as {
      data: Record<string, { type: "running" }>
    }
    return data.data
  }

  async inbox(sessionID: string, signal?: AbortSignal): Promise<OpenCodeInbox[]> {
    const data = (await (
      await this.call("GET", `/api/session/${encodeURIComponent(sessionID)}/inbox`, undefined, signal)
    ).json()) as { data: OpenCodeInbox[] }
    return data.data
  }

  async cancelInput(sessionID: string, inputID: string, signal?: AbortSignal): Promise<void> {
    await this.call(
      "DELETE",
      `/api/session/${encodeURIComponent(sessionID)}/inbox/${encodeURIComponent(inputID)}`,
      undefined,
      signal,
    )
  }

  async interrupt(sessionID: string, signal?: AbortSignal): Promise<boolean> {
    const data = (await (
      await this.call("POST", `/api/session/${encodeURIComponent(sessionID)}/interrupt?resume=false`, undefined, signal)
    ).json()) as { interrupted: boolean }
    return data.interrupted
  }

  /** 默认选项首次执行后可固定到原生会话，续派沿用已实际使用的选项。 */
  async selectOptions(sessionID: string, options: OpenCodeOptions, signal?: AbortSignal): Promise<void> {
    for (const key of ["agent", "model"] as const) {
      if (options[key] === undefined) continue
      await this.call("POST", `/api/session/${encodeURIComponent(sessionID)}/${key}`, { [key]: options[key] }, signal)
    }
  }

  async agents(directory: string, signal?: AbortSignal): Promise<{ id: string }[]> {
    const query = new URLSearchParams({ "location[directory]": directory })
    const data = (await (await this.call("GET", `/api/agent?${query}`, undefined, signal)).json()) as {
      data: { id: string }[]
    }
    return data.data
  }

  async models(
    directory: string,
    signal?: AbortSignal,
  ): Promise<{ id: string; providerID: string; enabled: boolean; variants: { id: string }[] }[]> {
    const query = new URLSearchParams({ "location[directory]": directory })
    const data = (await (await this.call("GET", `/api/model?${query}`, undefined, signal)).json()) as {
      data: { id: string; providerID: string; enabled: boolean; variants: { id: string }[] }[]
    }
    return data.data
  }
}
