/** 假的 OpenCode 后台服务：只实现 Okashi 用到的几个接口，用来替代真实模型输出。 */

import { createServer } from "node:http"
import { randomUUID } from "node:crypto"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

export const PASSWORD = "okashi-test-password"

/**
 * @param {{ replyDelayMs?: number, reply?: (text: string) => string, pageSize?: number,
 *   onRequest?: (request: any) => boolean | Promise<boolean>, onFinish?: (session: any) => void }} [options]
 */
export async function startFakeOpenCode(options = {}) {
  const replyDelayMs = options.replyDelayMs ?? 30
  const reply = options.reply ?? ((text) => `收到：${text}`)
  const sessions = new Map()
  const requests = []
  const instance = randomUUID().replaceAll("-", "")
  let nextID = 1
  let nextMessage = 1
  let clock = 0

  function sessionOf(id) {
    return sessions.get(id)
  }

  function finish(session) {
    if (session.done) return
    session.done = true
    clearTimeout(session.timer)
    session.time.idle = ++clock
    const text = reply(session.lastPrompt)
    session.messages.push({
      id: `msg_a_${nextMessage++}`,
      type: "assistant",
      agent: session.agent ?? "native-default",
      model: session.model ?? { providerID: "fake", id: "default", variant: "default" },
      finish: "stop",
      time: { created: Date.now(), completed: Date.now() },
      content: [
        { type: "reasoning", text: "internal reasoning" },
        { type: "text", text },
      ],
    })
    session.messages.push({
      id: `msg_i_${nextMessage++}`,
      type: "idle",
      outcome: "succeeded",
      time: { created: Date.now() },
    })
    options.onFinish?.(session)
    session.outcome = session.messages.findLast((message) => message.type === "idle")?.outcome
    for (const waiting of session.waiters.splice(0)) waiting()
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1")
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(body === undefined ? undefined : JSON.stringify(body))
    }

    const expected = "Basic " + Buffer.from(`opencode:${PASSWORD}`).toString("base64")
    if (req.headers.authorization !== expected) return send(401, { error: "unauthorized" })

    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined
    const sessionID = url.pathname.match(/^\/api\/(?:experimental\/)?session\/([^/]+)/)?.[1]
    const session = sessionID ? sessionOf(decodeURIComponent(sessionID)) : undefined
    requests.push({ method: req.method, path: url.pathname, query: url.searchParams, body })
    if (await options.onRequest?.({ method: req.method, url, body, session, send })) return

    if (req.method === "GET" && url.pathname === "/api/agent")
      return send(200, { data: [{ id: "native-default" }, { id: "worker" }] })
    if (req.method === "GET" && url.pathname === "/api/model")
      return send(200, {
        data: ["default", "worker"].map((id) => ({
          providerID: "fake",
          id,
          enabled: true,
          variants: [{ id: "high" }],
        })),
      })
    if (req.method === "GET" && url.pathname === "/api/session/active")
      return send(200, {
        data: Object.fromEntries(
          [...sessions].filter(([, item]) => !item.done).map(([id]) => [id, { type: "running" }]),
        ),
      })

    if (req.method === "POST" && url.pathname === "/api/session") {
      const id = `ses_fake_${instance}_${nextID++}`
      sessions.set(id, {
        id,
        directory: body?.location?.directory,
        title: body?.title,
        agent: body?.agent,
        model: body?.model,
        metadata: body?.metadata,
        time: {},
        messages: [],
        inbox: [],
        waiters: [],
        done: true,
        lastPrompt: "",
        prompts: [],
      })
      return send(200, { data: { id } })
    }

    const match = url.pathname.match(/^\/api\/(?:experimental\/)?session\/([^/]+)(?:\/(\w+))?(?:\/([^/]+))?$/)
    if (!match) return send(404, { error: "not found" })
    if (!session) return send(404, { _tag: "SessionNotFoundError", message: "session not found" })
    const action = match[2] ?? ""

    if (req.method === "GET" && action === "")
      return send(200, {
        data: {
          id: session.id,
          location: { directory: session.directory },
          agent: session.agent,
          model: session.model ? { ...session.model, variant: session.model.variant ?? "default" } : undefined,
          metadata: session.metadata,
          time: session.time,
          outcome: session.outcome,
          revert: session.revert,
        },
      })

    if (req.method === "POST" && (action === "agent" || action === "model")) {
      // 选择已生效的默认 agent 时，V2 可直接返回而不写会话字段或切换消息。
      if (action === "agent" && !session.agent && body.agent === "native-default") return send(204)
      session.messages.push({
        id: `msg_option_${nextMessage++}`,
        type: action === "agent" ? "agent-switched" : "model-switched",
        [action]: body[action],
        previous: session[action],
        time: { created: Date.now() },
      })
      session[action] = body[action]
      return send(204)
    }

    if (req.method === "POST" && action === "prompt") {
      session.lastPrompt = body.text
      session.prompts.push(body.text)
      session.done = false
      session.time.busy = ++clock
      clearTimeout(session.timer)
      const id = body.id ?? `msg_u_${nextMessage++}`
      session.messages.push({
        id,
        type: "user",
        time: { created: Date.now() },
        text: body.text,
        metadata: body.metadata,
      })
      session.timer = setTimeout(() => finish(session), replyDelayMs)
      return send(200, { data: { id, sessionID: session.id, type: "user", payload: { text: body.text } } })
    }

    if (req.method === "POST" && action === "wait") {
      if (session.done) {
        res.writeHead(204)
        return res.end()
      }
      await new Promise((resolve) => {
        session.waiters.push(resolve)
        res.on("close", () => {
          const index = session.waiters.indexOf(resolve)
          if (index >= 0) session.waiters.splice(index, 1)
          resolve()
        })
      })
      res.writeHead(204)
      return res.end()
    }

    if (req.method === "GET" && action === "message") {
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 20), options.pageSize ?? Infinity)
      const cursor = url.searchParams.get("cursor")
      if (cursor && url.searchParams.has("order")) return send(400, { _tag: "InvalidRequestError" })
      const [order, anchor] = cursor?.split("|") ?? [url.searchParams.get("order") ?? "desc"]
      const ordered = order === "desc" ? [...session.messages].reverse() : [...session.messages]
      // 游标携带顺序和消息边界，新增消息不会改变后续页的位置。
      const start = anchor ? ordered.findIndex((message) => message.id === anchor) + 1 : 0
      const messages = ordered.slice(start, start + limit)
      return send(200, {
        data: messages,
        cursor: { next: start + limit < ordered.length ? `${order}|${messages.at(-1).id}` : undefined },
      })
    }

    if (req.method === "GET" && action === "inbox") return send(200, { data: session.inbox })
    if (req.method === "DELETE" && action === "inbox") {
      session.inbox = session.inbox.filter((item) => item.id !== decodeURIComponent(match[3]))
      return send(204)
    }
    if (req.method === "POST" && action === "interrupt") {
      const interrupted = !session.done
      if (interrupted) {
        session.done = true
        clearTimeout(session.timer)
        session.time.idle = ++clock
        session.outcome = "interrupted"
        session.messages.push({
          id: `msg_i_${nextMessage++}`,
          type: "idle",
          outcome: "interrupted",
          time: { created: Date.now() },
        })
        for (const waiting of session.waiters.splice(0)) waiting()
      }
      return send(200, { interrupted })
    }

    return send(404, { error: "not found" })
  })

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const { port } = server.address()
  const serviceURL = `http://127.0.0.1:${port}`

  const dir = await mkdtemp(join(tmpdir(), "okashi-test-"))
  const serviceFile = join(dir, "service.json")
  await writeFile(
    serviceFile,
    JSON.stringify({ id: "test", version: "0.0.0", url: serviceURL, pid: process.pid, password: PASSWORD }),
  )

  return {
    url: serviceURL,
    serviceFile,
    home: join(dir, "home"),
    sessions,
    requests,
    finish,
    async close() {
      for (const session of sessions.values()) {
        clearTimeout(session.timer)
        for (const waiting of session.waiters.splice(0)) waiting()
      }
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
