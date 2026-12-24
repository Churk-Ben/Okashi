/** 假的 OpenCode 后台服务：只实现 Okashi 用到的几个接口，用来替代真实模型输出。 */

import { createServer } from "node:http"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

export const PASSWORD = "okashi-test-password"

/**
 * @param {{ replyDelayMs?: number, reply?: (text: string) => string }} [options]
 */
export async function startFakeOpenCode(options = {}) {
  const replyDelayMs = options.replyDelayMs ?? 30
  const reply = options.reply ?? ((text) => `收到：${text}`)
  const sessions = new Map()
  let nextID = 1

  function sessionOf(id) {
    return sessions.get(id)
  }

  function finish(session) {
    if (session.done) return
    session.done = true
    const text = reply(session.lastPrompt)
    session.messages.push({
      id: `msg_a_${session.messages.length}`,
      type: "assistant",
      time: { created: Date.now(), completed: Date.now() },
      content: [
        { type: "reasoning", text: "internal reasoning" },
        { type: "text", text },
      ],
    })
    session.messages.push({ id: `msg_i_${session.messages.length}`, type: "idle", time: { created: Date.now() } })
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

    if (req.method === "POST" && url.pathname === "/api/session") {
      const id = `ses_fake_${nextID++}`
      sessions.set(id, {
        id,
        directory: body?.location?.directory,
        title: body?.title,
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
    const session = sessionOf(decodeURIComponent(match[1]))
    if (!session) return send(404, { error: "session not found" })
    const action = match[2] ?? ""

    if (req.method === "GET" && action === "") return send(200, { data: { id: session.id, time: {} } })

    if (req.method === "POST" && action === "prompt") {
      session.lastPrompt = body.text
      session.prompts.push(body.text)
      session.done = false
      session.messages.push({
        id: `msg_u_${session.messages.length}`,
        type: "user",
        time: { created: Date.now() },
        text: body.text,
      })
      setTimeout(() => finish(session), replyDelayMs)
      return send(200, { data: { id: `inbox_${session.messages.length}` } })
    }

    if (req.method === "POST" && action === "wait") {
      if (session.done) {
        res.writeHead(204)
        return res.end()
      }
      await new Promise((resolve) => session.waiters.push(resolve))
      res.writeHead(204)
      return res.end()
    }

    if (req.method === "GET" && action === "message") {
      const limit = Number(url.searchParams.get("limit") ?? 20)
      const messages = [...session.messages].reverse().slice(0, limit)
      return send(200, { data: messages })
    }

    return send(404, { error: "not found" })
  })

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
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
    async close() {
      for (const session of sessions.values()) for (const waiting of session.waiters.splice(0)) waiting()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
