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
const cleanupError = (unconfirmed) => (error) =>
  error instanceof WorkerProviderError && error.cleanupUnconfirmed === unconfirmed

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

test("新建先确认 ID 检查点并隔离宿主，续派保持原生选项，未确认状态不投递", async (t) => {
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
  async function checkpoint(extra = {}) {
    const created = Promise.withResolvers()
    const saved = Promise.withResolvers()
    const result = run(extra, (event) => {
      if (event.type === "session.created") {
        created.resolve(event.sessionID)
        return saved.promise
      }
    })
    return { sessionID: await Promise.race([created.promise, result]), result, saved }
  }
  const initial = await checkpoint({ settings: selected, hostSessionID: hostID })
  const { sessionID } = initial
  assert.equal(prompts(fake).length, 0)
  initial.saved.resolve()
  assert.equal(await initial.result, "收到：本轮任务")
  assert.notEqual(sessionID, hostID)
  assert.equal(await run({ settings: selected, sessionID, prompt: "续派" }), "收到：续派")
  assert.equal(fake.sessions.get(hostID).prompts.length, 0)
  assert.deepEqual(fake.sessions.get(sessionID).model, { providerID: "fake", id: "worker" })
  await assert.rejects(run({ sessionID, settings: selected, hostSessionID: sessionID }), WorkerProviderError)

  // 模拟已知历史结束、原生会话又在运行；准备失败不能声称收尾已确认。
  fake.sessions.get(sessionID).done = false
  await assert.rejects(run({ sessionID, settings: selected }), cleanupError(true))
  fake.sessions.get(sessionID).done = true
  const idle = fake.sessions.get(sessionID).messages.at(-1)
  idle.outcome = "unknown"
  await assert.rejects(run({ sessionID, settings: selected }), cleanupError(true))
  idle.outcome = "succeeded"
  assert.equal(prompts(fake).length, 2)
  fake.sessions.get(sessionID).model = { providerID: "fake", id: "default" }
  await assert.rejects(run({ sessionID, settings: selected }), WorkerProviderError)
  assert.equal(prompts(fake).length, 2)
  await assert.rejects(run({ settings: { agent: "worker", model: "fake/worker#default" } }), WorkerProviderError)
  assert.equal(interrupts(fake).length, 0)

  const count = prompts(fake).length
  const failed = await checkpoint()
  const failure = assert.rejects(failed.result, cleanupError(false))
  failed.saved.reject(new Error("模拟 ID 保存失败"))
  await failure
  assert.equal(prompts(fake).length, count)

  const controller = new AbortController()
  const cancelled = await checkpoint({ signal: controller.signal })
  const cancellation = assert.rejects(cancelled.result, cleanupError(false))
  controller.abort()
  assert.equal(prompts(fake).length, count)
  cancelled.saved.resolve()
  await cancellation
  assert.equal(prompts(fake).length, count)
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
    (error) => cleanupError(false)(error) && !String(error).includes(diagnostic),
  )
  mode = "失败"
  await assert.rejects(run({ sessionID }), cleanupError(false))
  mode = "无正文"
  await assert.rejects(run({ sessionID }), cleanupError(false))
  mode = "正常"
  assert.equal(await run({ sessionID }), "收到：本轮任务")
  assert.equal(interrupts(fake).length, 0)
})

test("本轮输入或终态无法确认时不借用回复、不重建或重新投递", async (t) => {
  let mode = "输入缺失"
  const fake = await service(t, {
    onFinish(session) {
      if (mode === "输入缺失") session.messages.findLast((message) => message.type === "user").id = "msg_foreign"
      else session.messages.at(-1).outcome = "unknown"
    },
  })
  let sessionID
  await assert.rejects(
    run({}, (event) => {
      sessionID ??= event.sessionID
    }),
    cleanupError(true),
  )
  await assert.rejects(run({ sessionID }), cleanupError(true))
  assert.equal(prompts(fake).length, 1)

  mode = "终态不明"
  await assert.rejects(run(), cleanupError(true))
  assert.equal(prompts(fake).length, 2)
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
    cleanupError(false),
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

test("撤回后核对本轮输入，自有执行可中止，交接和清理未确认时不重投", async (t) => {
  let mode = "排队"
  const fake = await service(t, {
    replyDelayMs: 10_000,
    onRequest({ method, url, body, session, send }) {
      if (mode === "清理超时" && url.pathname.endsWith("/interrupt")) return true
      if (mode === "正常" || mode === "清理超时") return false
      if (url.pathname.endsWith("/prompt")) {
        const item = {
          id: body.id,
          sessionID: session.id,
          type: "user",
          payload: { text: body.text, metadata: body.metadata },
        }
        session.inbox.push(item)
        send(200, { data: item })
        return true
      }
      if (method !== "DELETE" || !url.pathname.includes("/inbox/")) return false
      if (mode === "仍在排队") {
        send(204)
        return true
      }
      if (mode === "排队") return false
      // 在 DELETE 到达时消费本轮输入，固定原生投递与撤回的交接窗口。
      const [item] = session.inbox.splice(0, 1)
      assert.equal(url.pathname.endsWith(`/${item.id}`), true)
      session.lastPrompt = item.payload.text
      session.prompts.push(item.payload.text)
      session.done = false
      session.time.busy = 1
      session.messages.push({
        id: item.id,
        type: "user",
        text: item.payload.text,
        metadata: item.payload.metadata,
        time: { created: Date.now() },
      })
      if (mode === "已结束" || mode === "交接") fake.finish(session)
      if (mode === "交接") {
        session.messages.push({ id: "msg_takeover", type: "user", text: "用户的新任务", time: { created: Date.now() } })
        session.done = false
        session.time.busy = session.time.idle + 1
      }
      // 输入已离开 inbox，默认 DELETE 仍返回 204。
      return false
    },
  })
  async function abort(extra = {}, unconfirmed = false) {
    const controller = new AbortController()
    let sessionID = extra.sessionID
    await assert.rejects(
      run({ ...extra, signal: controller.signal }, (event) => {
        sessionID ??= event.sessionID
        if (event.type === "input.accepted") {
          controller.abort()
        }
      }),
      cleanupError(unconfirmed),
    )
    return sessionID
  }
  async function resume(sessionID) {
    mode = "正常"
    assert.equal(
      await run({ sessionID }, (event) => {
        if (event.type === "input.accepted") fake.finish(fake.sessions.get(sessionID))
      }),
      "收到：本轮任务",
    )
  }
  async function blocked(sessionID) {
    const count = prompts(fake).length
    await abort({ sessionID }, true)
    assert.equal(prompts(fake).length, count)
  }

  const queued = await abort()
  assert.equal(fake.sessions.get(queued).inbox.length, 0)
  assert.equal(interrupts(fake).length, 0)
  await resume(queued)

  mode = "执行"
  const executing = await abort()
  assert.deepEqual(
    interrupts(fake).map((request) => request.path),
    [`/api/session/${executing}/interrupt`],
  )
  assert.equal(fake.sessions.get(executing).outcome, "interrupted")
  await resume(executing)

  // 有既往历史的会话也能确认本轮撤回。
  mode = "排队"
  await abort({ sessionID: queued })
  await resume(queued)

  mode = "已结束"
  const ended = await abort()
  assert.equal(fake.sessions.get(ended).outcome, "succeeded")
  assert.equal(interrupts(fake).length, 1)
  await resume(ended)

  mode = "仍在排队"
  const pending = await abort({}, true)
  assert.equal(fake.sessions.get(pending).inbox.length, 1)
  fake.sessions.get(pending).inbox = []
  await blocked(pending)

  mode = "交接"
  const takeover = await abort({}, true)
  const session = fake.sessions.get(takeover)
  assert.equal(session.done, false)
  assert.equal(session.messages.at(-1).id, "msg_takeover")
  assert.equal(interrupts(fake).length, 1)
  // 恢复可续派的自有终态，核对未确认清理仍阻止本进程重投。
  session.messages.pop()
  session.done = true
  session.time.busy = 1
  await blocked(takeover)

  mode = "清理超时"
  const unconfirmed = await abort({}, true)
  fake.finish(fake.sessions.get(unconfirmed))
  await blocked(unconfirmed)
})
