import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, watch } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { acpExecutor } from "../dist/worker/acp/client.js"
import { WorkerExecutionError } from "../dist/worker/api.js"

const fakeACP = fileURLToPath(new URL("./helpers/fake-acp.js", import.meta.url))
const cleanupError = (unconfirmed) => (error) => {
  assert.ok(error instanceof WorkerExecutionError)
  assert.equal(error.cleanupUnconfirmed, unconfirmed)
  assert.ok(!String(error).includes("PRIVATE_"))
  return true
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "okashi-acp-"))
  const trace = join(directory, "protocol.jsonl")
  await writeFile(trace, "")
  const records = () => {
    const text = readFileSync(trace, "utf8")
    return text
      .slice(0, text.lastIndexOf("\n") + 1)
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse)
  }
  const requests = (method, after = 0) =>
    records()
      .slice(after)
      .filter((item) => item.direction === "in" && item.method === method)
  const waiting = new Set()
  const watcher = watch(trace, () => {
    for (const item of waiting) {
      const request = requests(item.method, item.after)[0]
      if (!request) continue
      waiting.delete(item)
      item.resolve(request)
    }
  })
  t.after(async () => {
    watcher.close()
    await rm(directory, { recursive: true, force: true })
  })
  const profile = (scenario = "complete", extra = {}) => ({
    command: process.execPath,
    args: [fakeACP, scenario, trace],
    enabled: true,
    model: "",
    options: {},
    ...extra,
  })
  return {
    directory,
    records,
    requests,
    profile,
    waitForRequest(method, after = 0) {
      const found = requests(method, after)[0]
      if (found) return Promise.resolve(found)
      return new Promise((resolve) => waiting.add({ method, after, resolve }))
    },
    run(extra = {}) {
      return acpExecutor.run({
        directory,
        profile: profile(),
        prompt: "本轮任务",
        signal: t.signal,
        onSession: async () => {},
        onProgress: () => {},
        ...extra,
      })
    },
  }
}

test("新建先保存 ID 与实际选项，拒绝授权且仅拼接最后消息，续派优先 resume", { timeout: 5000 }, async (t) => {
  const fake = await fixture(t)
  const created = Promise.withResolvers()
  const saveID = Promise.withResolvers()
  const configured = Promise.withResolvers()
  const saveOptions = Promise.withResolvers()
  t.after(() => {
    saveID.resolve()
    saveOptions.resolve()
  })
  const selected = fake.profile("complete", { model: "fake-selected", options: { mode: "workspace-write" } })
  const progress = []
  let sessionID
  let effective
  const running = fake.run({
    profile: selected,
    onProgress: (event) => progress.push(event),
    async onSession(id, options) {
      sessionID = id
      if (options === undefined) {
        created.resolve(id)
        await saveID.promise
      } else {
        effective = options
        configured.resolve()
        await saveOptions.promise
      }
    },
  })
  await Promise.race([created.promise, running])
  assert.ok(sessionID)
  assert.equal(fake.requests("session/prompt").length, 0)
  saveID.resolve()
  await Promise.race([configured.promise, running])
  assert.ok(Object.values(effective).includes("fake-selected"))
  assert.ok(Object.values(effective).includes("workspace-write"))
  assert.equal(fake.requests("session/prompt").length, 0)
  saveOptions.resolve()
  assert.equal(await running, "收到：本轮任务")
  assert.ok(!JSON.stringify(progress).includes("PRIVATE_"))
  assert.equal(fake.requests("session/new")[0].params.cwd, fake.directory)
  assert.deepEqual(fake.requests("session/prompt")[0].params, {
    sessionId: sessionID,
    prompt: [{ type: "text", text: "本轮任务" }],
  })
  assert.deepEqual(fake.records().find((item) => item.direction === "in" && item.id === "permission-1").result, {
    outcome: { outcome: "selected", optionId: "deny-once" },
  })

  const after = fake.records().length
  assert.equal(await fake.run({ profile: selected, sessionID, effective, prompt: "续派" }), "收到：续派")
  assert.equal(fake.requests("session/new", after).length, 0)
  assert.equal(fake.requests("session/load", after).length, 0)
  assert.equal(fake.requests("session/set_config_option", after).length, 0)
  assert.equal(fake.requests("session/resume", after)[0].params.sessionId, sessionID)
  assert.equal(fake.requests("session/prompt", after)[0].params.sessionId, sessionID)
})

test("仅支持 load 时隔离历史回放，恢复失败或原生选项漂移均不重建和重投", { timeout: 5000 }, async (t) => {
  const fake = await fixture(t)
  let sessionID
  let effective
  assert.equal(
    await fake.run({
      async onSession(id, options) {
        sessionID = id
        if (options !== undefined) effective = options
      },
    }),
    "收到：本轮任务",
  )
  assert.ok(Object.values(effective).includes("fake-default"))
  assert.ok(Object.values(effective).includes("read-only"))

  const after = fake.records().length
  assert.equal(
    await fake.run({ sessionID, effective, profile: fake.profile("load-only"), prompt: "新一轮" }),
    "收到：新一轮",
  )
  assert.equal(fake.requests("session/load", after)[0].params.sessionId, sessionID)
  assert.equal(fake.requests("session/resume", after).length, 0)

  for (const scenario of ["resume-error", "resume-drift"]) {
    const start = fake.records().length
    await assert.rejects(fake.run({ sessionID, effective, profile: fake.profile(scenario) }), WorkerExecutionError)
    assert.equal(fake.requests("session/resume", start).length, 1)
    assert.equal(fake.requests("session/load", start).length, 0)
    assert.equal(fake.requests("session/new", start).length, 0)
    assert.equal(fake.requests("session/prompt", start).length, 0)
  }
})

test("检查点保存失败或保存期间取消均不投递，也不取消尚未执行的会话", { timeout: 5000 }, async (t) => {
  const fake = await fixture(t)
  await assert.rejects(
    fake.run({
      async onSession() {
        throw new Error("PRIVATE_CHECKPOINT_ERROR")
      },
    }),
    cleanupError(false),
  )

  const controller = new AbortController()
  const reached = Promise.withResolvers()
  const save = Promise.withResolvers()
  t.after(() => save.resolve())
  const cancelled = assert.rejects(
    fake.run({
      signal: AbortSignal.any([t.signal, controller.signal]),
      async onSession() {
        reached.resolve()
        await save.promise
      },
    }),
    cleanupError(false),
  )
  await Promise.race([reached.promise, cancelled])
  controller.abort()
  save.resolve()
  await cancelled
  assert.equal(fake.requests("session/prompt").length, 0)
  assert.equal(fake.requests("session/cancel").length, 0)
})

test("未公布的模型、权限值和未生效的权限设置均在投递前拒绝", { timeout: 5000 }, async (t) => {
  const fake = await fixture(t)
  const profiles = [
    fake.profile("unknown-default"),
    fake.profile("complete", { model: "unadvertised-model" }),
    fake.profile("complete", { options: { mode: "unadvertised-permission" } }),
    fake.profile("ignore-option", { options: { mode: "workspace-write" } }),
  ]
  for (const profile of profiles) await assert.rejects(fake.run({ profile }), cleanupError(false))
  assert.equal(fake.requests("session/prompt").length, 0)
})

test("无 ID 多片、空正文、部分正文后的错误和断线均不能交付成功", { timeout: 5000 }, async (t) => {
  const fake = await fixture(t)
  for (const [scenario, unconfirmed] of [
    ["ambiguous", false],
    ["empty", false],
    // JSON-RPC 内部错误没有 prompt 的 stopReason，不能确认此前的操作已停止。
    ["partial-error", true],
    ["partial-disconnect", true],
  ]) {
    const progress = []
    const after = fake.records().length
    await assert.rejects(
      fake.run({ profile: fake.profile(scenario), onProgress: (event) => progress.push(event) }),
      cleanupError(unconfirmed),
    )
    assert.equal(fake.requests("session/new", after).length, 1)
    assert.equal(fake.requests("session/prompt", after).length, 1)
    assert.ok(!JSON.stringify(progress).includes("PRIVATE_"))
  }
})

test("执行中 abort 只向本轮会话发送 cancel，缺少取消终态时给出持久阻断信号", { timeout: 5000 }, async (t) => {
  const fake = await fixture(t)
  for (const [scenario, unconfirmed] of [
    ["cancel", false],
    ["cancel-unconfirmed", true],
  ]) {
    const controller = new AbortController()
    const after = fake.records().length
    let sessionID
    const stopped = assert.rejects(
      fake.run({
        profile: fake.profile(scenario),
        signal: AbortSignal.any([t.signal, controller.signal]),
        async onSession(id) {
          sessionID = id
        },
      }),
      cleanupError(unconfirmed),
    )
    await Promise.race([fake.waitForRequest("session/prompt", after), stopped])
    controller.abort()
    await stopped
    assert.equal(fake.requests("session/prompt", after).length, 1)
    assert.deepEqual(
      fake.requests("session/cancel", after).map((item) => item.params.sessionId),
      [sessionID],
    )
  }
})
