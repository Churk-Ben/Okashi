/** 假的 OpenCode 后台服务：只实现 Okashi 用到的几个接口，用来替代真实模型输出。 */

import { createServer } from "node:http"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

export const PASSWORD = "okashi-test-password"

/**
 * @param {{ replyDelayMs?: number, reply?: (text: string) => string,
 *   onRequest?: (request: any) => boolean | Promise<boolean> }} [options]
 * onRequest 的 disconnect() 只断开当前连接；返回 true 时拦截默认处理，否则继续存储请求。
 */
export async function startFakeOpenCode(options = {}) {
  const replyDelayMs = options.replyDelayMs ?? 30
  const reply = options.reply ?? ((text) => `收到：${text}`)
  const sessions = new Map()
  const messageCursors = new Map()
  const requests = []
  let nextID = 1
  let nextCursorID = 1

  function finish(session) {
    if (session.done) return
    session.done = true
    clearTimeout(session.timer)
    const text = reply(session.lastPrompt)
    session.messages.push({
      id: `msg_a_${session.messages.length}`,
      type: "assistant",
      time: { created: Date.now(), completed: Date.now() },
      agent: session.agent ?? "fake",
      model: session.model ?? { providerID: "fake", id: "fake" },
      finish: "stop",
      content: [
        { type: "reasoning", text: "internal reasoning" },
        { type: "text", text },
      ],
    })
    session.messages.push({
      id: `msg_i_${session.messages.length}`,
      type: "idle",
      time: { created: Date.now() },
      outcome: "succeeded",
    })
    for (const waiting of session.waiters.splice(0)) waiting()
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1")
    const send = (status, body) => {
      if (res.destroyed) return
      res.writeHead(status, { "content-type": "application/json" })
      res.end(body === undefined ? undefined : JSON.stringify(body))
    }
    const disconnect = () => {
      res.destroy()
    }

    const expected = "Basic " + Buffer.from(`opencode:${PASSWORD}`).toString("base64")
    if (req.headers.authorization !== expected) return send(401, { error: "unauthorized" })

    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined
    requests.push({ method: req.method, path: url.pathname, query: url.searchParams, body })
    if (await options.onRequest?.({ method: req.method, url, body, send, disconnect })) return

    if (req.method === "POST" && url.pathname === "/api/session") {
      const id = `ses_fake_${nextID++}`
      sessions.set(id, {
        id,
        directory: body?.location?.directory,
        title: body?.title,
        agent: body?.agent,
        model: body?.model,
        messages: [],
        waiters: [],
        done: true,
        lastPrompt: "",
        prompts: [],
      })
      return send(200, { data: { id } })
    }

    const match = url.pathname.match(/^\/api\/(?:experimental\/)?session\/([^/]+)(?:\/(\w+))?$/)
    if (!match) return send(404, { error: "not found" })
    const session = sessions.get(decodeURIComponent(match[1]))
    if (!session) return send(404, { error: "session not found" })
    const action = match[2] ?? ""

    if (req.method === "POST" && action === "prompt") {
      session.lastPrompt = body.text
      session.prompts.push(body.text)
      session.done = false
      clearTimeout(session.timer)
      const id = body.id ?? `msg_u_${session.messages.length}`
      const time = { created: Date.now() }
      const payload = { text: body.text }
      for (const key of ["files", "agents", "skills", "metadata"]) {
        if (body[key] !== undefined) payload[key] = body[key]
      }
      session.messages.push({
        id,
        type: "user",
        time,
        ...payload,
      })
      session.timer = setTimeout(() => finish(session), replyDelayMs)
      return send(200, {
        data: { id, sessionID: session.id, time, type: "user", payload, delivery: body.delivery ?? "steer" },
      })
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
      const limit = Number(url.searchParams.get("limit") ?? 20)
      if (!Number.isSafeInteger(limit) || limit < 1) return send(400, { error: "invalid limit" })
      const cursor = url.searchParams.get("cursor")
      const order = url.searchParams.get("order")
      let page
      if (cursor !== null) {
        page = messageCursors.get(cursor)
        if (order !== null || page?.sessionID !== session.id) return send(400, { error: "invalid cursor" })
      } else {
        if (order !== null && order !== "asc" && order !== "desc") return send(400, { error: "invalid order" })
        // 游标绑定会话和消息快照，翻页不受后续追加影响。
        const messages = [...session.messages]
        if (order !== "asc") messages.reverse()
        page = { sessionID: session.id, messages, offset: 0 }
      }
      const data = page.messages.slice(page.offset, page.offset + limit)
      const offset = page.offset + data.length
      let next = null
      if (offset < page.messages.length) {
        next = `cursor_fake_${nextCursorID++}`
        messageCursors.set(next, { ...page, offset })
      }
      return send(200, { data, cursor: { next } })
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
    finish,
    requests,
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
