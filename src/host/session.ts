/** OpenCode 后台服务的 HTTP 客户端：建会话、发消息、等空闲、读消息。 */

import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { SafeError } from "../infra/safety.js"
import { parseModelRef, type HostConfig } from "./config.js"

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

/** 指定输入 ID 的投递被服务明确拒绝，供调用方与结果未知区分。 */
export class PromptRejectedError extends SafeError {
  constructor(readonly status: number) {
    super(`OpenCode 拒绝投递输入（HTTP ${status}）`)
  }
}

/** OpenCode 后台服务的注册文件：OKASHI_OC_SERVICE → 配置里的 host_agent.service_file → XDG 状态目录。 */
export function serviceFile(configured = ""): string {
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return process.env.OKASHI_OC_SERVICE || configured || join(state, "opencode", "service.json")
}

export async function findService(configured = ""): Promise<ServiceInfo> {
  let raw: string
  try {
    raw = await readFile(serviceFile(configured), "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT")
      throw new SafeError("找不到 OpenCode 后台服务注册信息，请确认 OpenCode 已启动")
    throw new SafeError("无法读取 OpenCode 后台服务注册信息，请检查访问权限")
  }
  let info: { url?: unknown; password?: unknown } | null
  try {
    info = JSON.parse(raw)
  } catch {
    throw new SafeError("OpenCode 服务注册信息格式无效，请检查服务状态")
  }
  if (typeof info?.url !== "string") throw new SafeError("OpenCode 服务注册信息格式无效，请检查服务状态")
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

export class HostSession {
  constructor(
    private readonly service: ServiceInfo,
    private readonly sessionOptions: {
      agent?: string
      model?: { providerID: string; id: string; variant?: string }
    } = {},
  ) {}

  static async connect(host: HostConfig): Promise<HostSession> {
    return new HostSession(await findService(host.service_file), {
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

  private async call(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    promptReceipt = false,
  ): Promise<Response> {
    signal?.throwIfAborted()
    let url: URL
    try {
      url = new URL(path, this.service.url)
    } catch {
      throw new SafeError("OpenCode 服务地址无效，请检查服务注册信息")
    }
    let response: Response
    try {
      response = await fetch(url, {
        method,
        headers: this.headers(),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
        redirect: method === "POST" ? "manual" : undefined,
      })
    } catch {
      signal?.throwIfAborted()
      throw new SafeError("无法连接 OpenCode 服务，请检查服务状态")
    }
    signal?.throwIfAborted()
    if (promptReceipt && [400, 401, 403, 404, 409].includes(response.status))
      throw new PromptRejectedError(response.status)
    if (!response.ok) throw new SafeError(`OpenCode 请求失败（HTTP ${response.status}）`)
    return response
  }

  private async readJSON(response: Response, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted()
    let data: unknown
    try {
      data = await response.json()
    } catch {
      signal?.throwIfAborted()
      throw new SafeError("无法解析 OpenCode 服务响应，请检查接口版本")
    }
    signal?.throwIfAborted()
    return data
  }

  async createSession(directory: string, title?: string): Promise<string> {
    const body: Record<string, unknown> = { location: { directory } }
    if (title) body.title = title
    if (this.sessionOptions.agent) body.agent = this.sessionOptions.agent
    if (this.sessionOptions.model) body.model = this.sessionOptions.model
    const data = (await this.readJSON(await this.call("POST", "/api/session", body))) as {
      data?: { id?: unknown }
    } | null
    if (typeof data?.data?.id !== "string") throw new SafeError("OpenCode 服务返回的会话信息无效，请检查接口版本")
    return data.data.id
  }

  async prompt(sessionID: string, text: string, id?: string): Promise<void> {
    const response = await this.call(
      "POST",
      `/api/session/${encodeURIComponent(sessionID)}/prompt`,
      id === undefined ? { text } : { text, id },
      undefined,
      id !== undefined,
    )
    if (id === undefined) return
    const data = (await this.readJSON(response)) as {
      data?: { id?: unknown; sessionID?: unknown; type?: unknown }
    } | null
    if (data?.data?.id !== id || data?.data?.sessionID !== sessionID || data?.data?.type !== "user")
      throw new SafeError("OpenCode 输入投递回执不符，请核对原生会话；不会自动重新投递")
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

  async messages(sessionID: string, limit = 20, signal?: AbortSignal): Promise<OpenCodeMessage[]> {
    const data = (await this.readJSON(
      await this.call(
        "GET",
        `/api/session/${encodeURIComponent(sessionID)}/message?order=desc&limit=${limit}`,
        undefined,
        signal,
      ),
      signal,
    )) as { data?: unknown } | null
    if (!Array.isArray(data?.data)) throw new SafeError("OpenCode 服务返回的消息列表无效，请检查接口版本")
    return data.data
  }
}
