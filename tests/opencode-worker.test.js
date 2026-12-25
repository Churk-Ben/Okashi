import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import { resolve, join } from "node:path"
import { opencodeWorkerProvider as provider } from "../dist/providers/opencode.js"
import { WorkerProviderError } from "../dist/core/worker-provider.js"
import { OpenCode } from "../dist/core/opencode.js"
import { startFakeOpenCode, PASSWORD } from "./helpers/fake-opencode.js"

const directory = resolve("/tmp/okashi-fake-project")
const settings = { agent: "worker", model: "fake/worker#high" }
const run = (extra = {}, onEvent = () => {}) =>
  provider.run({ directory, prompt: "本轮任务", signal: new AbortController().signal, settings, ...extra }, onEvent)
const prompts = (fake) => fake.requests.filter((request) => request.path.endsWith("/prompt"))
const interrupts = (fake) => fake.requests.filter((request) => request.path.endsWith("/interrupt"))

async function service(t, options) {
  const fake = await startFakeOpenCode(options)
  await mkdir(fake.home)
  await writeFile(join(fake.home, "config.toml"), '[host_agent.opencode]\nagent = "host"\nmodel = "host/host"\n')
  const values = {
    OKASHI_HOME: fake.home,
    OKASHI_CONFIG: join(fake.home, "config.toml"),
    OKASHI_OC_SERVICE: fake.serviceFile,
  }
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]))
  Object.assign(process.env, values)
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await fake.close()
  })
  return fake
}

async function first(extra = {}) {
  let sessionID
  const reply = await run(extra, (event) => {
    sessionID ??= event.sessionID
  })
  return { sessionID, reply }
}

test("新建和续派隔离宿主，省略 variant 接受原生默认，显式 variant 必须一致", async (t) => {
  const fake = await service(t, {
    onFinish(session) {
      session.messages.at(-2).model = { providerID: "fake", id: "worker", variant: "high" }
    },
  })
  const host = new OpenCode(
    { url: fake.url, password: PASSWORD },
    { agent: "host", model: { providerID: "host", id: "host" } },
  )
  const hostID = await host.createSession(directory)
  const selected = { agent: "worker", model: "fake/worker" }
  const { sessionID } = await first({ settings: selected, hostSessionID: hostID })
  assert.notEqual(sessionID, hostID)
  assert.equal(await run({ settings: selected, sessionID, prompt: "续派" }), "收到：续派")
  assert.equal(fake.sessions.get(hostID).prompts.length, 0)
  assert.deepEqual(fake.sessions.get(sessionID).model, { providerID: "fake", id: "worker" })
  await assert.rejects(run({ sessionID, settings: selected, hostSessionID: sessionID }), WorkerProviderError)

  fake.sessions.get(sessionID).model = { providerID: "fake", id: "default" }
  await assert.rejects(run({ sessionID, settings: selected }), WorkerProviderError)
  assert.equal(prompts(fake).length, 2)
  await assert.rejects(run({ settings: { agent: "worker", model: "fake/worker#default" } }), WorkerProviderError)
  assert.equal(interrupts(fake).length, 0)
})

test("默认选项续派固定到原生实际选择，长历史分页只交付本轮最终正文", async (t) => {
  const fake = await service(t, {
    pageSize: 17,
    onFinish(session) {
      const final = session.messages.at(-2)
      final.time = { created: 1, completed: 2 }
      session.messages.splice(
        -2,
        0,
        ...Array.from({ length: 105 }, (_, index) => ({
          ...final,
          id: `msg_step_${session.prompts.length}_${index}`,
          finish: "tool-calls",
          content: [{ type: "reasoning", text: "内部推理" }],
        })),
      )
    },
  })
  const defaults = { agent: "", model: "" }
  const { sessionID } = await first({ settings: defaults, prompt: "旧任务" })
  const session = fake.sessions.get(sessionID)
  for (const message of session.messages) message.time = { ...message.time, created: Date.now() + 86_400_000 }
  assert.equal(await run({ settings: defaults, sessionID, prompt: "新任务" }), "收到：新任务")
  assert.equal(session.messages.findLast((message) => message.type === "assistant").agent, "native-default")
  assert.deepEqual(session.model, { providerID: "fake", id: "default", variant: "default" })
  assert.ok(fake.requests.some((request) => request.path.endsWith("/message") && request.query.has("cursor")))
})

test("prompt 明确拒绝、原生失败和空正文保留错误，核对后仍可续派，不进入中止", async (t) => {
  let mode = "拒绝"
  const diagnostic = "Bearer sensitive-token-123456789 command=private-command"
  const fake = await service(t, {
    onRequest({ url, send }) {
      if (mode !== "拒绝" || !url.pathname.endsWith("/prompt")) return false
      send(403, { _tag: "ForbiddenError", message: diagnostic })
      return true
    },
    onFinish(session) {
      if (mode === "失败") {
        Object.assign(session.messages.at(-1), {
          outcome: "failed",
          error: { type: "Permission.BlockedError", message: diagnostic },
        })
      }
      if (mode === "无正文") session.messages.at(-2).content = [{ type: "reasoning", text: diagnostic }]
    },
  })
  let sessionID
  await assert.rejects(
    run({}, (event) => {
      sessionID ??= event.sessionID
    }),
    (error) => error instanceof WorkerProviderError && !String(error).includes(diagnostic),
  )
  mode = "失败"
  await assert.rejects(run({ sessionID }), WorkerProviderError)
  mode = "无正文"
  await assert.rejects(run({ sessionID }), WorkerProviderError)
  mode = "正常"
  assert.equal(await run({ sessionID }), "收到：本轮任务")
  assert.equal(interrupts(fake).length, 0)
})

test("找不到本轮原生输入时不借用回复、不重建或重新投递", async (t) => {
  const fake = await service(t, {
    onFinish(session) {
      session.messages.findLast((message) => message.type === "user").id = "msg_foreign"
    },
  })
  let sessionID
  await assert.rejects(
    run({}, (event) => {
      sessionID ??= event.sessionID
    }),
    WorkerProviderError,
  )
  await assert.rejects(run({ sessionID }), WorkerProviderError)
  assert.equal(prompts(fake).length, 1)
})

test("wait 提前返回空闲时继续等本轮；超时只中止自有执行，清理后原会话可续派", async (t) => {
  const controller = new AbortController()
  let sessionID
  let early = true
  const fake = await service(t, {
    replyDelayMs: 10_000,
    onRequest({ url, send }) {
      if (url.pathname !== `/api/experimental/session/${sessionID}/wait` || controller.signal.aborted) return false
      if (early) {
        early = false
        send(204)
        return true
      }
      controller.abort()
      return false
    },
  })
  const hostID = await new OpenCode({ url: fake.url, password: PASSWORD }).createSession(directory)
  fake.sessions.get(hostID).done = false
  await assert.rejects(
    run({ signal: controller.signal, hostSessionID: hostID }, (event) => {
      sessionID ??= event.sessionID
    }),
    WorkerProviderError,
  )
  assert.deepEqual(
    interrupts(fake).map((request) => request.path),
    [`/api/session/${sessionID}/interrupt`],
  )
  assert.equal(fake.sessions.get(hostID).done, false)
  assert.equal(
    await run({ sessionID, prompt: "核对后续派" }, (event) => {
      if (event.type === "input.accepted") fake.finish(fake.sessions.get(sessionID))
    }),
    "收到：核对后续派",
  )
})

test("取消只删自有排队输入，不中止已交接执行；清理超时阻止后续重投", async (t) => {
  let mode = "排队"
  const fake = await service(t, {
    replyDelayMs: 10_000,
    onRequest({ url, body, session, send }) {
      if (mode === "清理超时" && url.pathname.endsWith("/interrupt")) return true
      if (mode !== "排队" || !url.pathname.endsWith("/prompt")) return false
      const item = { id: body.id, sessionID: session.id, type: "user", payload: { text: body.text } }
      session.inbox.push(item)
      send(200, { data: item })
      return true
    },
  })
  async function abort(extra = {}, accepted = () => {}) {
    const controller = new AbortController()
    let sessionID
    await assert.rejects(
      run({ ...extra, signal: controller.signal }, (event) => {
        sessionID ??= event.sessionID
        if (event.type === "input.accepted") {
          accepted(sessionID)
          controller.abort()
        }
      }),
      WorkerProviderError,
    )
    return sessionID
  }
  const queued = await abort()
  assert.equal(fake.sessions.get(queued).inbox.length, 0)
  mode = "交接"
  await abort({ sessionID: queued }, (id) => {
    const session = fake.sessions.get(id)
    fake.finish(session)
    session.messages.push({ id: "msg_takeover", type: "user", text: "用户的新任务", time: { created: Date.now() } })
    session.done = false
  })
  assert.equal(interrupts(fake).length, 0)
  mode = "清理超时"
  const unconfirmed = await abort()
  fake.finish(fake.sessions.get(unconfirmed))
  const count = prompts(fake).length
  await assert.rejects(run({ sessionID: unconfirmed }), WorkerProviderError)
  assert.equal(prompts(fake).length, count)
})
