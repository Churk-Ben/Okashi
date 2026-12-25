import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, watch, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { startFakeMiyu } from "./helpers/fake-miyu.js"
import { startFakeOpenCode } from "./helpers/fake-opencode.js"
import { createQuestion, createTask, newQuestion, newTask, updateTask } from "../dist/host/store.js"

const cliEntry = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js")
const taskID = /t_[0-9a-f]{8}/
const cursor = (response) => response.match(/^after: (\S+)$/m)[1]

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

async function questionRecord(fake, id) {
  return JSON.parse(await readFile(join(fake.home, "questions", id + ".json"), "utf8"))
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args })
  const out = result.content.map((part) => part.text ?? "").join("\n")
  assert.ok(!result.isError, out)
  return out
}

/** HTTP 替身到达指定请求后暂停，由用例明确放行。 */
function barrier() {
  const reached = Promise.withResolvers()
  const released = Promise.withResolvers()
  return {
    reached: reached.promise,
    release: released.resolve,
    hold() {
      reached.resolve()
      return released.promise
    },
  }
}

test("任务和询问创建不覆盖，短锁有界争用，失败清理自有文件", { timeout: 5000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), "okashi-task-store-"))
  const previous = process.env.OKASHI_HOME
  process.env.OKASHI_HOME = home
  try {
    const task = await createTask(newTask("E:/fake/project", "session", "原记录"))
    const path = join(home, "tasks", task.id + ".json")
    const original = await readFile(path, "utf8")
    await assert.rejects(createTask({ ...task, title: "不能覆盖" }))
    const question = await createQuestion(newQuestion(task.id, "parent-session", "原问题"))
    const questionPath = join(home, "questions", question.id + ".json")
    const originalQuestion = await readFile(questionPath, "utf8")
    await assert.rejects(createQuestion({ ...question, question: "不能覆盖" }))
    assert.equal(await readFile(questionPath, "utf8"), originalQuestion)
    assert.deepEqual(await readdir(join(home, "questions")), [question.id + ".json"])
    await writeFile(path + ".tmp", "非本次写入的文件")
    await assert.rejects(
      updateTask(task.id, (current) => {
        // 模拟编码失败，覆盖已创建临时文件之后的异常清理。
        current.turns.push(current)
      }),
    )
    assert.equal(await readFile(path, "utf8"), original)
    assert.deepEqual((await readdir(join(home, "tasks"))).sort(), [task.id + ".json", task.id + ".json.tmp"])

    await writeFile(path + ".lock", "其他进程持有", { flag: "wx" })
    let invoked = false
    await assert.rejects(
      updateTask(task.id, () => {
        invoked = true
      }),
    )
    assert.equal(invoked, false)
    assert.equal(await readFile(path + ".lock", "utf8"), "其他进程持有")
    await unlink(path + ".lock")
    await updateTask(task.id, (current) => {
      current.title = "恢复更新"
    })
    assert.equal(JSON.parse(await readFile(path, "utf8")).title, "恢复更新")
    assert.equal(await readFile(path + ".tmp", "utf8"), "非本次写入的文件")
    assert.deepEqual((await readdir(join(home, "tasks"))).sort(), [task.id + ".json", task.id + ".json.tmp"])
  } finally {
    if (previous === undefined) delete process.env.OKASHI_HOME
    else process.env.OKASHI_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})

test("新建和续接任务都用 okashi_wait 取回话，沿用同一会话", async () => {
  const fake = await startFakeOpenCode({
    replyDelayMs: 40,
    reply: (text) => `收到：${text}\nAuthorization: Bearer PRIVATE_NATIVE`,
  })
  const client = await openClient(fake)
  try {
    const out = await call(client, "okashi_delegate", {
      message: "最近启动好像慢了，先看看，别改代码。",
      directory: "E:/fake/project",
    })
    const id = out.match(taskID)[0]
    const [session] = [...fake.sessions.values()]
    fake.finish(session)
    // 本轮输入位于次页，中间工具步骤的文字不能成为最终结果。
    session.messages.splice(
      1,
      0,
      ...Array.from({ length: 21 }, (_, index) => ({
        id: `msg_step_${index}`,
        type: "assistant",
        time: { created: 1, completed: 2 },
        finish: "tool-calls",
        content: [{ type: "text", text: "工具步骤" }],
      })),
    )
    const waited = await call(client, "okashi_wait", { task: id, wait_seconds: 5 })
    assert.ok(fake.requests.some((item) => item.query.has("cursor") && !item.query.has("order")))
    assert.match(waited, /最近启动好像慢了/)
    assert.equal(await call(client, "okashi_wait", { task: id, wait_seconds: 0 }), waited)

    assert.equal(session.directory, "E:/fake/project")
    assert.equal(session.prompts.length, 1)
    assert.match(session.prompts[0], /宿主（host）/)
    assert.match(session.prompts[0], /最近启动好像慢了/)

    const record = await taskRecord(fake, id)
    assert.equal(record.turns[0].submission, "accepted")
    assert.equal(record.turns[0].execution, "succeeded")
    assert.equal(record.turns[0].inputID, session.messages[0].id)
    assert.equal(record.turns[1].replySource, "native")
    assert.ok(!JSON.stringify([record, waited]).includes("PRIVATE_NATIVE"))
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
    assert.notEqual((await taskRecord(fake, id)).turns[2].inputID, record.turns[0].inputID)

    await call(client, "okashi_delegate", { task: id, message: "失败残文" })
    fake.finish(session)
    session.messages.at(-1).outcome = "failed"
    session.messages.at(-2).error = { message: "PRIVATE_NATIVE_ERROR" }
    const failed = await call(client, "okashi_wait", { task: id, wait_seconds: 2 })
    const saved = await taskRecord(fake, id)
    assert.equal(saved.turns.at(-1).execution, "failed")
    assert.equal(saved.status, "failed")
    assert.ok(!failed.includes("收到：失败残文"))
    assert.ok(!JSON.stringify([failed, saved]).includes("PRIVATE_NATIVE_ERROR"))

    // 去掉输入身份模拟升级前的任务；读取已保存回话不应触发网络请求或迁移。
    const path = join(fake.home, "tasks", id + ".json")
    const legacy = JSON.stringify({ ...record, turns: record.turns.map(({ role, text, at }) => ({ role, text, at })) })
    await writeFile(path, legacy)
    const count = fake.requests.length
    assert.ok((await call(client, "okashi_wait", { task: id })).includes(record.turns[1].text))
    assert.ok((await client.callTool({ name: "okashi_delegate", arguments: { task: id, message: "继续" } })).isError)
    assert.equal(fake.requests.length, count)
    assert.equal(await readFile(path, "utf8"), legacy)
  } finally {
    await client.close()
    await fake.close()
  }
})

test("okashi_wait 带回中途提问，不重复唤醒门户，双方可继续等答复和回话", async () => {
  const fake = await startFakeOpenCode({ replyDelayMs: 60000 })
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
    for (let i = 0; i < 50 && !(await taskRecord(fake, task)).waits?.length; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal((await taskRecord(fake, task)).waits.length, 1)
    const asked = await call(host, "supervisor_ask", { question: "要不要动 X？", task })
    const question = asked.match(/q_[0-9a-f]{8}/)[0]

    const out = await waiting
    assert.ok(out.includes(question))
    assert.match(out, /要不要动 X？/)
    assert.equal(miyu.messages.length, 0)
    assert.equal((await taskRecord(fake, task)).waits, undefined)

    const [answer] = await Promise.all([
      call(host, "supervisor_wait", { question, wait_seconds: 5 }),
      call(client, "okashi_answer", { question, answer: "先别动 X" }),
    ])
    assert.match(answer, /先别动 X/)
    fake.finish([...fake.sessions.values()][0])
    const waited = await call(client, "okashi_wait", { task, wait_seconds: 5 })
    // 首答通知也是原生输入，同一执行段内无法确定回话属于哪条指令。
    assert.ok(!waited.includes("先别动 X"))
    assert.equal((await taskRecord(fake, task)).turns[0].execution, "unconfirmed")
    await call(host, "supervisor_report", { task, message: "已按决定保留 X" })
    assert.ok((await call(client, "okashi_wait", { task, wait_seconds: 0 })).includes("已按决定保留 X"))
  } finally {
    await host.close()
    await client.close()
    await miyu.close()
    await fake.close()
  }
})

test("旧配置不阻塞转达，host 汇报自动唤醒门户", async () => {
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  const fake = await startFakeOpenCode({ replyDelayMs: 1000 })
  await mkdir(fake.home)
  await writeFile(join(fake.home, "config.toml"), "[host_agent]\nreply_wait_seconds = 5\n")
  const miyu = await startFakeMiyu()
  const client = await openClient(fake, miyu)
  const host = await openClient(fake, miyu, "host-mcp")
  try {
    assert.equal(client.getServerVersion()?.version, version)
    assert.equal(host.getServerVersion()?.version, version)

    const out = await call(client, "okashi_delegate", {
      message: "查一下启动慢的原因。",
      directory: "E:/fake/project",
      supervisor_session: "01a2a37d-test",
    })
    const id = out.match(taskID)[0]
    const [session] = [...fake.sessions.values()]
    assert.equal(session.done, false)
    assert.equal(session.prompts.length, 1)

    // 遗留时间标记和过期登记不能抑制唤醒。
    const path = join(fake.home, "tasks", id + ".json")
    await writeFile(
      path,
      JSON.stringify({
        ...(await taskRecord(fake, id)),
        waitingSince: Date.now(),
        waits: [{ id: "expired", turn: 0, nextEvent: 1, expiresAt: Date.now() - 1 }],
      }),
    )
    await call(host, "supervisor_report", {
      message: "阶段汇报：已经定位到重复读取配置。\nAPI_KEY=PRIVATE_REPORT",
      task: id,
    })
    assert.deepEqual(miyu.versions, [version])
    assert.equal(miyu.messages.length, 1)
    assert.equal(miyu.messages[0].session, "01a2a37d-test")
    assert.equal(miyu.messages[0].from, "okashi")
    assert.match(miyu.messages[0].text, /阶段汇报：已经定位到重复读取配置/)
    assert.match(miyu.messages[0].text, new RegExp(id))

    const status = await call(client, "okashi_status", { task: id })
    assert.match(status, /状态：replied/)
    assert.match(status, /最近回话：阶段汇报：已经定位到重复读取配置。/)
    const waited = await call(client, "okashi_wait", { task: id, wait_seconds: 1 })
    assert.ok(!JSON.stringify([miyu.messages, await taskRecord(fake, id), status, waited]).includes("PRIVATE_REPORT"))
    assert.match(waited, /阶段汇报：已经定位到重复读取配置/)
    const question = (await call(host, "supervisor_ask", { task: id, question: "需要继续吗？" })).match(
      /q_[a-f0-9]{8}/,
    )[0]
    const next = (after) => call(client, "okashi_wait", { task: id, wait_seconds: 0, after })
    const pending = await next(cursor(waited))
    assert.ok(pending.includes(question))
    assert.equal(await next(), pending)
    await call(client, "okashi_answer", { question, answer: "继续" })
    assert.equal(cursor(await next(cursor(pending))), cursor(pending))
    await call(host, "supervisor_report", { task: id, message: "最终汇报" })
    const final = await next(cursor(pending))
    assert.ok(final.includes("最终汇报"))
    assert.equal(await next(cursor(waited)), final)
    assert.equal(await next(), waited)
    await call(client, "okashi_delegate", { task: id, message: "下一轮" })
    assert.equal(
      (await client.callTool({ name: "okashi_wait", arguments: { task: id, after: cursor(final), wait_seconds: 0 } }))
        .isError,
      true,
    )
  } finally {
    await host.close()
    await client.close()
    await miyu.close()
    await fake.close()
  }
})

test("并发等待、续接和汇报保留所有轮次，旧等待不清除新等待或错存原生回复", { timeout: 10000 }, async () => {
  const cancelled = barrier()
  const first = barrier()
  const old = barrier()
  const latest = barrier()
  const reads = [cancelled, first, old, latest]
  const nativeReply = (text, inputID) => [
    { type: "idle", id: "msg_idle", outcome: "succeeded" },
    {
      id: "msg_result",
      type: "assistant",
      time: { created: 1, completed: 2 },
      finish: "stop",
      content: [{ type: "text", text }],
    },
    { id: inputID, type: "user" },
  ]
  const fake = await startFakeOpenCode({
    replyDelayMs: 60000,
    async onRequest({ url, send }) {
      if (url.pathname.endsWith("/wait")) {
        send(204)
        return true
      }
      if (url.pathname.endsWith("/message") && reads.length) {
        send(200, { data: await reads.shift().hold(), cursor: {} })
        return true
      }
    },
  })
  const client = await openClient(fake)
  const other = await openClient(fake)
  const host = await openClient(fake, undefined, "host-mcp")
  try {
    const delegated = await call(client, "okashi_delegate", {
      directory: "E:/fake/project",
      message: "首轮调查",
      supervisor_session: "parent-session",
    })
    const task = delegated.match(taskID)[0]
    // 取消 MCP 请求后服务端须自行撤销登记，即使 HTTP 正文还没返回。
    const controller = new AbortController()
    const stopped = assert.rejects(
      client.callTool({ name: "okashi_wait", arguments: { task, wait_seconds: 5 } }, undefined, {
        signal: controller.signal,
      }),
    )
    await cancelled.reached
    const changes = watch(join(fake.home, "tasks"), { signal: AbortSignal.timeout(2000) })
    const cleanup = (async () => {
      for await (const _ of changes) {
        const current = await taskRecord(fake, task)
        if (!current.waits?.length) return current
      }
    })()
    controller.abort()
    await stopped
    const afterCancel = await cleanup
    assert.equal(afterCancel.status, "running")
    assert.equal(afterCancel.turns.length, 1)
    const firstID = afterCancel.turns[0].inputID
    cancelled.release(nativeReply("取消后迟到的正文", firstID))
    const firstWait = call(client, "okashi_wait", { task, wait_seconds: 5 })
    await first.reached
    const oldWait = other.callTool({ name: "okashi_wait", arguments: { task, wait_seconds: 5 } })
    await old.reached
    const active = (await taskRecord(fake, task)).waits
    assert.equal(new Set(active.map((w) => w.id)).size, 2)
    const oldMarker = active[1].id

    // 汇报落盘时，两个等待都已取得旧快照并停在读原生消息处。
    await call(host, "supervisor_report", { task, message: "调查进展" })
    first.release(nativeReply("不应覆盖汇报的原生正文", firstID))
    assert.ok((await firstWait).includes("调查进展"))
    const reported = await taskRecord(fake, task)
    assert.deepEqual(
      reported.waits.map((w) => w.id),
      [oldMarker],
    )
    assert.deepEqual(
      reported.turns.map((turn) => turn.text),
      ["首轮调查", "调查进展"],
    )

    await Promise.all([
      call(client, "okashi_delegate", { task, message: "补充限制甲" }),
      call(other, "okashi_delegate", { task, message: "补充限制乙" }),
    ])
    const latestWait = call(client, "okashi_wait", { task, wait_seconds: 5 })
    await latest.reached
    const latestMarker = (await taskRecord(fake, task)).waits[0].id
    assert.notEqual(latestMarker, oldMarker)

    old.release(nativeReply("旧轮迟到的原生正文", firstID))
    assert.equal((await oldWait).isError, true)
    const continued = await taskRecord(fake, task)
    assert.deepEqual(
      continued.waits.map((w) => w.id),
      [latestMarker],
    )
    assert.equal(continued.status, "running")
    assert.deepEqual(
      continued.turns.filter((turn) => turn.role === "host").map((turn) => turn.text),
      ["调查进展"],
    )
    assert.deepEqual(
      continued.turns
        .filter((turn) => turn.role === "supervisor")
        .map((turn) => turn.text)
        .sort(),
      ["首轮调查", "补充限制甲", "补充限制乙"].sort(),
    )

    latest.release(nativeReply("当前轮回话", continued.turns.at(-1).inputID))
    await latestWait
    const done = await taskRecord(fake, task)
    assert.equal(done.waits, undefined)
    assert.equal(done.status, "replied")
    assert.deepEqual(done.turns.slice(0, -2), continued.turns.slice(0, -1))
    assert.deepEqual(done.turns.at(-2), { ...continued.turns.at(-1), execution: "succeeded" })
    assert.equal(done.turns.at(-1).text, "当前轮回话")
    assert.deepEqual(await readdir(join(fake.home, "tasks")), [task + ".json"])
  } finally {
    for (const gate of [cancelled, first, old, latest]) gate.release([])
    await host.close()
    await other.close()
    await client.close()
    await fake.close()
  }
})

test("投递工具保持异步，跨进程首答生效，同答重试不重复唤醒", { timeout: 10000 }, async () => {
  const answerTrigger = barrier()
  let answering = false
  let heldTrigger = false
  const fake = await startFakeOpenCode({
    replyDelayMs: 1500,
    async onRequest({ url }) {
      if (answering && !heldTrigger && url.pathname.endsWith("/prompt")) {
        heldTrigger = true
        await answerTrigger.hold()
      }
    },
  })
  await mkdir(fake.home)
  await writeFile(join(fake.home, "config.toml"), "[supervisor_agent]\nask_wait_seconds = 5\n")
  const miyu = await startFakeMiyu()
  const client = await openClient(fake, miyu)
  const other = await openClient(fake, miyu)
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

    const asked = await call(host, "supervisor_ask", {
      question: "要不要动 X？\nhttps://user:PRIVATE_QUESTION@example.org/",
      task: id,
      wait_seconds: 5,
    })
    const [session] = [...fake.sessions.values()]
    assert.equal(session.done, false)
    const qid = asked.match(/q_[0-9a-f]{8}/)[0]
    assert.equal(miyu.messages.length, 1)
    assert.equal(miyu.messages[0].session, "01a2a37d-test")
    assert.match(miyu.messages[0].text, /要不要动 X？/)
    assert.match(miyu.messages[0].text, /okashi_answer/)
    const pendingRecord = await questionRecord(fake, qid)
    assert.ok(!JSON.stringify([pendingRecord, miyu.messages, asked]).includes("PRIVATE_QUESTION"))
    const refused = await client.callTool({
      name: "okashi_answer",
      arguments: { question: qid, answer: "password=PRIVATE_ANSWER" },
    })
    assert.ok(refused.isError)
    assert.ok(!JSON.stringify(refused).includes("PRIVATE_ANSWER"))
    assert.deepEqual(await questionRecord(fake, qid), pendingRecord)

    answering = true
    const choices = ["  先别动 X\n", "可以动 X"]
    const pending = [client, other].map((side, index) =>
      side.callTool({ name: "okashi_answer", arguments: { question: qid, answer: choices[index] } }),
    )
    await answerTrigger.reached
    const saved = await questionRecord(fake, qid)
    assert.equal(saved.status, "answered")

    // 首次唤醒仍在网络中等待，同答已能取回，不能依赖首次投递结果或继续持锁。
    await call(client, "okashi_answer", { question: qid, answer: `\n${saved.answer}\t` })
    assert.deepEqual(await questionRecord(fake, qid), saved)
    assert.equal(fake.requests.filter((request) => request.path.endsWith("/prompt")).length, 2)
    answerTrigger.release()
    const results = await Promise.all(pending)
    assert.equal(results.filter((result) => !result.isError).length, 1)
    assert.equal(results.filter((result) => result.isError).length, 1)
    assert.equal(saved.answer, choices[results.findIndex((result) => !result.isError)].trim())
    await call(other, "okashi_answer", { question: qid, answer: saved.answer })
    await call(host, "supervisor_wait", { question: qid, wait_seconds: 0 })
    assert.deepEqual(await questionRecord(fake, qid), saved)
    assert.equal(session.prompts.length, 2)
    assert.ok(session.prompts[1].includes(saved.answer))
    // 旧答复按原文判等，展示时脱敏，不重写旧文件或再次触发通知。
    const legacy = JSON.stringify({ ...saved, answer: "password=PRIVATE_OLD" })
    const path = join(fake.home, "questions", qid + ".json")
    await writeFile(path, legacy)
    const repeated = await call(other, "okashi_answer", { question: qid, answer: " password=PRIVATE_OLD " })
    const previous = await call(host, "supervisor_wait", { question: qid, wait_seconds: 0 })
    assert.ok(!JSON.stringify([repeated, previous]).includes("PRIVATE_OLD"))
    assert.equal(await readFile(path, "utf8"), legacy)
    assert.equal(session.prompts.length, 2)
    assert.deepEqual(await readdir(join(fake.home, "questions")), [qid + ".json"])
  } finally {
    answerTrigger.release()
    await host.close()
    await other.close()
    await client.close()
    await miyu.close()
    await fake.close()
  }
})

test("提交前保存输入身份，区分未知与拒绝，迟到回执不覆盖汇报或新轮", async () => {
  const lateFailure = barrier()
  const received = barrier()
  const fake = await startFakeOpenCode({
    async onRequest({ url, body, send, disconnect }) {
      if (url.pathname.endsWith("/prompt") && body.text === "接收后断线") {
        await received.hold()
        disconnect()
        return false
      }
      if (url.pathname.endsWith("/prompt") && body.text === "错误回执") {
        send(200, { data: { type: "user", id: body.id, sessionID: "ses_OTHER" } })
        return true
      }
      if (url.pathname.endsWith("/prompt") && body.text === "迟到的失败") {
        await lateFailure.hold()
        send(400, { _tag: "InvalidRequestError" })
        return true
      }
    },
  })
  const client = await openClient(fake)
  const host = await openClient(fake, undefined, "host-mcp")
  try {
    const out = await call(client, "okashi_delegate", {
      message: "确认范围",
      directory: "E:/fake/project",
      supervisor_session: "missing-session",
    })
    const task = out.match(taskID)[0]
    fake.finish([...fake.sessions.values()][0])
    const lost = call(client, "okashi_delegate", { task, message: "接收后断线" })
    await received.reached
    const pending = (await taskRecord(fake, task)).turns.at(-1)
    assert.match(pending.inputID, /^msg_/)
    assert.equal(pending.inputID, fake.requests.at(-1).body.id)
    assert.equal(pending.submission, "pending")
    received.release()
    assert.ok((await lost).includes(task))
    assert.ok([...fake.sessions.values()][0].messages.some((item) => item.id === pending.inputID))
    assert.equal((await taskRecord(fake, task)).turns.at(-1).submission, "unknown")
    fake.finish([...fake.sessions.values()][0])
    const recovered = await call(client, "okashi_wait", { task, wait_seconds: 2 })
    assert.ok(recovered.includes("收到：接收后断线"))
    assert.equal((await taskRecord(fake, task)).turns.at(-2).execution, "succeeded")
    assert.equal(fake.requests.filter((r) => r.body?.id === pending.inputID).length, 1)
    await call(client, "okashi_delegate", { task, message: "错误回执" })
    assert.equal((await taskRecord(fake, task)).turns.at(-1).submission, "unknown")
    const asked = await call(host, "supervisor_ask", { task, question: "可以动 X 吗？" })
    const question = asked.match(/q_[0-9a-f]{8}/)[0]
    assert.ok((await call(client, "okashi_wait", { task, wait_seconds: 0 })).includes(question))

    // 旧投递在网络中等待时，新轮和汇报均已落盘。
    const late = client.callTool({ name: "okashi_delegate", arguments: { task, message: "迟到的失败" } })
    await lateFailure.reached
    await call(client, "okashi_delegate", { task, message: "新轮指令" })
    await call(host, "supervisor_report", { task, message: "新轮汇报" })
    const newer = await taskRecord(fake, task)
    lateFailure.release()
    assert.equal((await late).isError, true)
    const afterLate = await taskRecord(fake, task)
    assert.equal(afterLate.turns.at(-3).submission, "rejected")
    assert.deepEqual(afterLate.turns.slice(-2), newer.turns.slice(-2))
    assert.equal(afterLate.turns.at(-1).replySource, "report")
    assert.equal(afterLate.status, "replied")

    // 模拟绑定的 OpenCode 会话已不存在。
    fake.sessions.clear()
    await call(client, "okashi_answer", { question, answer: "先别动 X" })
    const saved = await questionRecord(fake, question)
    assert.equal(saved.status, "answered")
    assert.equal(saved.answer, "先别动 X")
    const prompts = fake.requests.filter((request) => request.path.endsWith("/prompt")).length
    await call(client, "okashi_answer", { question, answer: "  先别动 X\n" })
    assert.deepEqual(await questionRecord(fake, question), saved)
    assert.equal(fake.requests.filter((request) => request.path.endsWith("/prompt")).length, prompts)
    assert.match(await call(host, "supervisor_wait", { question, wait_seconds: 0 }), /先别动 X/)
    const result = await client.callTool({ name: "okashi_delegate", arguments: { task, message: "继续" } })
    assert.ok(result.isError)
    assert.equal((await taskRecord(fake, task)).status, "failed")
    assert.equal((await taskRecord(fake, task)).turns.at(-1).submission, "rejected")
  } finally {
    received.release()
    lateFailure.release()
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
    const unsafe = await client.callTool({
      name: "okashi_delegate",
      arguments: { message: "检查", directory: "E:/fake/project", title: "token=PRIVATE_TITLE" },
    })
    assert.ok(unsafe.isError)
    assert.ok(!JSON.stringify(unsafe).includes("PRIVATE_TITLE"))
    assert.equal(fake.requests.length, 0)
  } finally {
    await client.close()
    await fake.close()
  }
})
