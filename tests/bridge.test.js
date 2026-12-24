import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { startFakeMiyu } from "./helpers/fake-miyu.js"
import { startFakeOpenCode } from "./helpers/fake-opencode.js"

const cliEntry = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js")
const taskID = /t_[0-9a-f]{8}/

async function openClient(fake, miyu, service = "supervisor-mcp") {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliEntry, service],
    env: {
      ...process.env,
      OKASHI_HOME: fake.home,
      OKASHI_CONFIG: join(fake.home, "config.toml"),
      OKASHI_OC_SERVICE: fake.serviceFile,
      MIYU_HOME: miyu?.home ?? join(fake.home, "missing-miyu"),
    },
    stderr: "inherit",
  })
  const client = new Client({ name: "okashi-test", version: "0.0.0" })
  await client.connect(transport)
  return client
}

async function taskRecord(fake, id) {
  return JSON.parse(await readFile(join(fake.home, "tasks", id + ".json"), "utf8"))
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args })
  const out = result.content.map((part) => part.text ?? "").join("\n")
  assert.ok(!result.isError, out)
  return out
}

test("新建和续接任务都用 okashi_wait 取回话，沿用同一会话", async () => {
  const fake = await startFakeOpenCode({ replyDelayMs: 40 })
  const client = await openClient(fake)
  try {
    const out = await call(client, "okashi_delegate", {
      message: "最近启动好像慢了，先看看，别改代码。",
      directory: "E:/fake/project",
    })
    const id = out.match(taskID)[0]
    const waited = await call(client, "okashi_wait", { task: id, wait_seconds: 5 })
    assert.match(waited, /最近启动好像慢了/)
    assert.equal(await call(client, "okashi_wait", { task: id, wait_seconds: 0 }), waited)

    const [session] = [...fake.sessions.values()]
    assert.equal(session.directory, "E:/fake/project")
    assert.equal(session.prompts.length, 1)
    assert.match(session.prompts[0], /宿主（host）/)
    assert.match(session.prompts[0], /最近启动好像慢了/)

    const record = await taskRecord(fake, id)
    assert.equal(record.turns[0].text, "最近启动好像慢了，先看看，别改代码。")
    assert.equal(record.status, "replied")
    assert.equal(record.turns.length, 2)

    const status = await call(client, "okashi_status", { task: id })
    assert.match(status, /状态：replied/)
    assert.match(status, /最近回话：收到：/)
    assert.match(status, /最近转达：最近启动好像慢了，先看看，别改代码。/)

    const list = await call(client, "okashi_list", {})
    assert.ok(list.includes(id))

    // 同一个任务的后续追问走同一个会话。
    const next = await call(client, "okashi_delegate", {
      task: id,
      message: "只改重复读取配置的地方。",
    })
    assert.ok(next.includes(id))
    const reply = await call(client, "okashi_wait", { task: id, wait_seconds: 5 })
    assert.match(reply, /收到：只改重复读取配置的地方/)
    assert.equal(fake.sessions.size, 1)
    assert.equal(session.prompts.length, 2)
    assert.equal(session.prompts[1], "只改重复读取配置的地方。")
  } finally {
    await client.close()
    await fake.close()
  }
})

test("okashi_wait 带回中途提问，不重复唤醒门户，双方可继续等答复和回话", async () => {
  const fake = await startFakeOpenCode({ replyDelayMs: 2000 })
  const miyu = await startFakeMiyu()
  const client = await openClient(fake, miyu)
  const host = await openClient(fake, miyu, "host-mcp")
  try {
    const delegated = await call(client, "okashi_delegate", {
      message: "小决策测试",
      directory: "E:/fake/project",
      supervisor_session: "01a2a37d-test",
    })
    const task = delegated.match(taskID)[0]
    const waiting = call(client, "okashi_wait", { task, wait_seconds: 5 })
    for (let i = 0; i < 50 && !(await taskRecord(fake, task)).waitingSince; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.ok((await taskRecord(fake, task)).waitingSince)
    const asked = await call(host, "supervisor_ask", { question: "要不要动 X？", task })
    const question = asked.match(/q_[0-9a-f]{8}/)[0]

    const out = await waiting
    assert.ok(out.includes(question))
    assert.match(out, /要不要动 X？/)
    assert.equal(miyu.messages.length, 0)
    assert.equal((await taskRecord(fake, task)).waitingSince, undefined)

    const [answer] = await Promise.all([
      call(host, "supervisor_wait", { question, wait_seconds: 5 }),
      call(client, "okashi_answer", { question, answer: "先别动 X" }),
    ])
    assert.match(answer, /先别动 X/)
    const waited = await call(client, "okashi_wait", { task, wait_seconds: 5 })
    assert.match(waited, /先别动 X/)
  } finally {
    await host.close()
    await client.close()
    await miyu.close()
    await fake.close()
  }
})

test("旧配置不阻塞转达，host 汇报自动唤醒门户", async () => {
  const fake = await startFakeOpenCode({ replyDelayMs: 1000 })
  await mkdir(fake.home)
  await writeFile(join(fake.home, "config.toml"), "[host_agent]\nreply_wait_seconds = 5\n")
  const miyu = await startFakeMiyu()
  const client = await openClient(fake, miyu)
  const host = await openClient(fake, miyu, "host-mcp")
  try {
    const out = await call(client, "okashi_delegate", {
      message: "查一下启动慢的原因。",
      directory: "E:/fake/project",
      supervisor_session: "01a2a37d-test",
    })
    const id = out.match(taskID)[0]
    const [session] = [...fake.sessions.values()]
    assert.equal(session.done, false)
    assert.equal(session.prompts.length, 1)

    await call(host, "supervisor_report", {
      message: "阶段汇报：已经定位到重复读取配置。",
      task: id,
    })
    assert.equal(miyu.messages.length, 1)
    assert.equal(miyu.messages[0].session, "01a2a37d-test")
    assert.equal(miyu.messages[0].from, "okashi")
    assert.match(miyu.messages[0].text, /阶段汇报：已经定位到重复读取配置/)
    assert.match(miyu.messages[0].text, new RegExp(id))

    const status = await call(client, "okashi_status", { task: id })
    assert.match(status, /状态：replied/)
    assert.match(status, /最近回话：阶段汇报：已经定位到重复读取配置。/)
    const waited = await call(client, "okashi_wait", { task: id, wait_seconds: 1 })
    assert.match(waited, /阶段汇报：已经定位到重复读取配置/)
  } finally {
    await host.close()
    await client.close()
    await miyu.close()
    await fake.close()
  }
})

test("投递工具不公开 wait_seconds，旧调用仍立即返回，门户答复唤醒宿主", async () => {
  const fake = await startFakeOpenCode({ replyDelayMs: 1500 })
  await mkdir(fake.home)
  await writeFile(join(fake.home, "config.toml"), "[supervisor_agent]\nask_wait_seconds = 5\n")
  const miyu = await startFakeMiyu()
  const client = await openClient(fake, miyu)
  const host = await openClient(fake, miyu, "host-mcp")
  try {
    for (const [side, send, wait] of [
      [client, "okashi_delegate", "okashi_wait"],
      [host, "supervisor_ask", "supervisor_wait"],
    ]) {
      const { tools } = await side.listTools()
      const properties = (name) => tools.find((tool) => tool.name === name).inputSchema.properties
      assert.equal(properties(send).wait_seconds, undefined)
      assert.equal(properties(wait).wait_seconds.type, "number")
    }
    const out = await call(client, "okashi_delegate", {
      message: "小决策异步测试",
      directory: "E:/fake/project",
      supervisor_session: "01a2a37d-test",
      wait_seconds: 5,
    })
    const id = out.match(taskID)[0]

    const asked = await call(host, "supervisor_ask", { question: "要不要动 X？", task: id, wait_seconds: 5 })
    const [session] = [...fake.sessions.values()]
    assert.equal(session.done, false)
    const qid = asked.match(/q_[0-9a-f]{8}/)[0]
    assert.equal(miyu.messages.length, 1)
    assert.equal(miyu.messages[0].session, "01a2a37d-test")
    assert.match(miyu.messages[0].text, /要不要动 X？/)
    assert.match(miyu.messages[0].text, /okashi_answer/)

    await call(client, "okashi_answer", { question: qid, answer: "先别动 X" })
    assert.equal(session.prompts.length, 2)
    assert.match(session.prompts[1], /先别动 X/)
  } finally {
    await host.close()
    await client.close()
    await miyu.close()
    await fake.close()
  }
})

test("唤醒失败仍能取回问题和答复，转达失败则标记任务失败", async () => {
  const fake = await startFakeOpenCode()
  const client = await openClient(fake)
  const host = await openClient(fake, undefined, "host-mcp")
  try {
    const out = await call(client, "okashi_delegate", {
      message: "确认范围",
      directory: "E:/fake/project",
      supervisor_session: "missing-session",
    })
    const task = out.match(taskID)[0]
    const asked = await call(host, "supervisor_ask", { task, question: "可以动 X 吗？" })
    const question = asked.match(/q_[0-9a-f]{8}/)[0]
    assert.ok((await call(client, "okashi_wait", { task, wait_seconds: 0 })).includes(question))

    // 模拟绑定的 OpenCode 会话已不存在。
    fake.sessions.clear()
    await call(client, "okashi_answer", { question, answer: "先别动 X" })
    assert.match(await call(host, "supervisor_wait", { question, wait_seconds: 0 }), /先别动 X/)
    const result = await client.callTool({ name: "okashi_delegate", arguments: { task, message: "继续" } })
    assert.ok(result.isError)
    assert.equal((await taskRecord(fake, task)).status, "failed")
  } finally {
    await host.close()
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
