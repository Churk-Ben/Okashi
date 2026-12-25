/** 假的 Miyu 核心：只实现本机行协议的 hello 和 session.send，用来验证 Okashi 往门户会话投 trigger。 */

import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

export async function startFakeMiyu() {
  const home = await mkdtemp(join(tmpdir(), "okashi-miyu-"))
  const token = "a".repeat(64)
  const run = join(home, "run")
  await mkdir(run, { recursive: true })
  const socketPath =
    process.platform === "win32" ? `\\\\.\\pipe\\okashi-fake-miyu-${randomUUID()}` : join(run, "core.sock")
  const messages = []
  const versions = []
  const sockets = new Set()

  const server = createServer((socket) => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
    socket.setEncoding("utf8")
    let buffer = ""
    socket.on("data", (chunk) => {
      buffer += chunk
      let index = buffer.indexOf("\n")
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf("\n")
        if (!line) continue
        let request
        try {
          request = JSON.parse(line)
        } catch {
          continue
        }
        const reply = (body) => socket.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...body }) + "\n")
        if (request.method === "hello") {
          if (request.params?.token !== token) {
            reply({ error: { code: -32001, message: "bad token", data: { reason: "bad_token" } } })
            continue
          }
          versions.push(request.params?.head?.version)
          reply({
            result: {
              protocol: 1,
              core: { version: "2026.12.5" },
              language: "zh",
              view: 1,
              sandbox: { usable: true },
            },
          })
        } else if (request.method === "session.send") {
          messages.push(request.params)
          reply({ result: { events: [1], cwd: "~" } })
        } else {
          reply({ error: { code: -32601, message: "method not found" } })
        }
      }
    })
  })

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(socketPath, resolve)
    })
    // run/socket 是注册文件，里面写实际连接路径；Unix 套接字不能和它共用同一个路径。
    await writeFile(join(run, "socket"), socketPath + "\n")
    await writeFile(join(run, "token"), token + "\n")
  } catch (error) {
    await new Promise((resolve) => server.close(resolve))
    throw error
  }

  return {
    home,
    token,
    messages,
    versions,
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
