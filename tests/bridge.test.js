import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { startFakeOpenCode } from "./helpers/fake-opencode.js"

const mcpEntry = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "mcp.js")
const taskID = /t_[0-9a-f]{8}/

async function openClient(fake) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpEntry],
    env: { ...process.env, OKASHI_HOME: fake.home, OKASHI_OC_SERVICE: fake.serviceFile },
    stderr: "inherit",
  })
  const client = new Client({ name: "okashi-test", version: "0.0.0" })
  await client.connect(transport)
  return client
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args })
  const out = result.content.map((part) => part.text ?? "").join("\n")
  assert.ok(!result.isError, out)
  return out
}

test("新任务：转达后收到 Astra 的回话，并记进任务", async () => {
  const fake = await startFakeOpenCode({ replyDelayMs: 40 })
  const client = await openClient(fake)
  try {
    const out = await call(client, "okashi_delegate", {
      message: "最近启动好像慢了，先看看，别改代码。",
      directory: "E:/fake/project",
      wait_seconds: 5,
    })
    assert.match(out, taskID)
    assert.match(out, /状态 replied/)
    assert.match(out, /收到：最近启动好像慢了/)

    const [session] = [...fake.sessions.values()]
    assert.equal(session.directory, "E:/fake/project")

    const id = out.match(taskID)[0]
    const status = await call(client, "okashi_status", { task: id })
    assert.match(status, /状态：replied/)
    assert.match(status, /最近回话：收到：/)

    const list = await call(client, "okashi_list", {})
    assert.ok(list.includes(id))

    // 同一个任务的后续追问走同一个会话。
    const next = await call(client, "okashi_delegate", { task: id, message: "只改重复读取配置的地方。", wait_seconds: 5 })
    assert.match(next, /收到：只改重复读取配置的地方/)
    assert.equal(fake.sessions.size, 1)
  } finally {
    await client.close()
    await fake.close()
  }
})

test("Astra 还没回时返回还在跑，之后用 okashi_wait 取回话", async () => {
  const fake = await startFakeOpenCode({ replyDelayMs: 250 })
  const client = await openClient(fake)
  try {
    const out = await call(client, "okashi_delegate", {
      message: "启动慢了，先看看。",
      directory: "E:/fake/project",
      wait_seconds: 0,
    })
    assert.match(out, /还在跑/)
    const id = out.match(taskID)[0]

    const waited = await call(client, "okashi_wait", { task: id, wait_seconds: 5 })
    assert.match(waited, /状态 replied/)
    assert.match(waited, /收到：启动慢了/)

    // 再 wait 一次应该直接拿到已经记下的回话，不会重复等。
    const again = await call(client, "okashi_wait", { task: id, wait_seconds: 1 })
    assert.match(again, /收到：启动慢了/)
  } finally {
    await client.close()
    await fake.close()
  }
})

test("缺 directory 的新任务给出明确报错", async () => {
  const fake = await startFakeOpenCode()
  const client = await openClient(fake)
  try {
    const result = await client.callTool({ name: "okashi_delegate", arguments: { message: "看看" } })
    assert.ok(result.isError)
    assert.match(result.content[0].text, /directory/)
  } finally {
    await client.close()
    await fake.close()
  }
})
