import { test } from "node:test"
import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { dirname } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { startFakeMiyu } from "./helpers/fake-miyu.js"
import { startFakeOpenCode } from "./helpers/fake-opencode.js"

const cliEntry = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js")
const taskID = /t_[0-9a-f]{8}/

async function openClient(fake, miyu) {
  const env = { ...process.env, OKASHI_HOME: fake.home, OKASHI_OC_SERVICE: fake.serviceFile }
  if (miyu) env.MIYU_HOME = miyu.home
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliEntry, "supervisor-mcp"],
    env,
    stderr: "inherit",
  })
  const client = new Client({ name: "okashi-test", version: "0.0.0" })
  await client.connect(transport)
  return client
}

async function openHostClient(fake, miyu) {
  const env = { ...process.env, OKASHI_HOME: fake.home, OKASHI_OC_SERVICE: fake.serviceFile }
  if (miyu) env.MIYU_HOME = miyu.home
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliEntry, "host-mcp"],
    env,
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

test("新任务：转达后收到 host 的回话，并记进任务", async () => {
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
    assert.match(out, /最近启动好像慢了/)

    const [session] = [...fake.sessions.values()]
    assert.equal(session.directory, "E:/fake/project")
    assert.equal(session.prompts.length, 1)
    assert.match(session.prompts[0], /宿主（host）/)
    assert.match(session.prompts[0], /最近启动好像慢了/)

    const id = out.match(taskID)[0]
    const [taskFile] = (await readdir(join(fake.home, "tasks"))).filter((name) => name.endsWith(".json"))
    const record = JSON.parse(await readFile(join(fake.home, "tasks", taskFile), "utf8"))
    assert.equal(record.turns[0].text, "最近启动好像慢了，先看看，别改代码。")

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
      wait_seconds: 5,
    })
    assert.match(next, /收到：只改重复读取配置的地方/)
    assert.equal(fake.sessions.size, 1)
    assert.equal(session.prompts.length, 2)
    assert.equal(session.prompts[1], "只改重复读取配置的地方。")
  } finally {
    await client.close()
    await fake.close()
  }
})

test("host 还没回时返回还在跑，之后用 okashi_wait 取回话", async () => {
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
    assert.match(waited, /启动慢了/)

    // 再 wait 一次应该直接拿到已经记下的回话，不会重复等。
    const again = await call(client, "okashi_wait", { task: id, wait_seconds: 1 })
    assert.match(again, /启动慢了/)
  } finally {
    await client.close()
    await fake.close()
  }
})

test("host 中途提问：转达提前带回问题，回答后继续等到回话", async () => {
  const fake = await startFakeOpenCode({ replyDelayMs: 2000 })
  const client = await openClient(fake)
  process.env.OKASHI_HOME = fake.home
  try {
    // 假装 host 还在干活（会话一直忙到 2 秒后），中途问 supervisor 一个小决策。
    const delegated = call(client, "okashi_delegate", {
      message: "小决策测试",
      directory: "E:/fake/project",
      supervisor_session: "01a2a37d-test",
      wait_seconds: 15,
    })

    let taskID
    for (let i = 0; i < 50 && !taskID; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      const names = await readdir(join(fake.home, "tasks")).catch(() => [])
      const task = names.find((name) => name.endsWith(".json"))
      if (!task) continue
      const record = JSON.parse(await readFile(join(fake.home, "tasks", task), "utf8"))
      if (record.waitingSince) taskID = record.id
    }
    assert.ok(taskID, "应该有任务的 waitingSince")

    const { askSupervisor } = await import("../dist/core/ask.js")
    const asking = askSupervisor({ question: "要不要动 X？", task: taskID, waitSeconds: 10 })

    const out = await delegated
    assert.match(out, /宿主 中途在问你/)
    assert.match(out, /要不要动 X？/)
    const qid = out.match(/q_[0-9a-f]{8}/)[0]

    await call(client, "okashi_answer", { question: qid, answer: "先别动 X" })
    const answer = await asking
    assert.equal(answer.answer, "先别动 X")

    const waited = await call(client, "okashi_wait", { task: taskID, wait_seconds: 10 })
    assert.match(waited, /状态 replied/)
    assert.match(waited, /小决策测试/)
  } finally {
    delete process.env.OKASHI_HOME
    await client.close()
    await fake.close()
  }
})

test("默认转达不阻塞，host 汇报自动唤醒门户", async () => {
  const fake = await startFakeOpenCode({ replyDelayMs: 1000 })
  const miyu = await startFakeMiyu()
  const client = await openClient(fake, miyu)
  const host = await openHostClient(fake, miyu)
  try {
    const started = Date.now()
    const out = await call(client, "okashi_delegate", {
      message: "查一下启动慢的原因。",
      directory: "E:/fake/project",
      supervisor_session: "01a2a37d-test",
    })
    assert.ok(Date.now() - started < 800, "默认不等 host 跑完")
    assert.match(out, /不阻塞当前会话/)
    assert.doesNotMatch(out, /状态 replied/)
    const id = out.match(taskID)[0]
    const [session] = [...fake.sessions.values()]
    assert.equal(session.prompts.length, 1)

    const reported = await call(host, "supervisor_report", {
      message: "阶段汇报：已经定位到重复读取配置。",
      task: id,
    })
    assert.match(reported, /已自动唤醒门户/)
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

test("默认提问不阻塞，门户答复自动唤醒宿主会话", async () => {
  const fake = await startFakeOpenCode({ replyDelayMs: 1500 })
  const miyu = await startFakeMiyu()
  const client = await openClient(fake, miyu)
  const host = await openHostClient(fake, miyu)
  try {
    const out = await call(client, "okashi_delegate", {
      message: "小决策异步测试",
      directory: "E:/fake/project",
      supervisor_session: "01a2a37d-test",
      wait_seconds: 0,
    })
    const id = out.match(taskID)[0]

    const asked = await call(host, "supervisor_ask", { question: "要不要动 X？", task: id })
    assert.match(asked, /不阻塞当前会话/)
    const qid = asked.match(/q_[0-9a-f]{8}/)[0]
    assert.equal(miyu.messages.length, 1)
    assert.equal(miyu.messages[0].session, "01a2a37d-test")
    assert.match(miyu.messages[0].text, /要不要动 X？/)
    assert.match(miyu.messages[0].text, /okashi_answer/)

    const answered = await call(client, "okashi_answer", { question: qid, answer: "先别动 X" })
    assert.match(answered, /已自动唤醒 host/)
    const [session] = [...fake.sessions.values()]
    assert.equal(session.prompts.length, 2)
    assert.match(session.prompts[1], /先别动 X/)
  } finally {
    await host.close()
    await client.close()
    await miyu.close()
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
