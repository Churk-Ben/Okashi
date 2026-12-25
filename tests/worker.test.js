import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter, once } from "node:events"
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAssignments } from "../dist/host/assignments.js"
import { claimWorkerTurn, createWorker, loadWorker, saveWorkerTurn } from "../dist/host/store.js"
import { WorkerExecutionError } from "../dist/worker/api.js"

/** 执行端在取得会话和结束两个位置可控暂停，验证宿主的磁盘状态和通知顺序。 */
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "okashi-worker-"))
  const old = process.env.OKASHI_HOME
  process.env.OKASHI_HOME = directory
  t.after(async () => {
    if (old === undefined) delete process.env.OKASHI_HOME
    else process.env.OKASHI_HOME = old
    await rm(directory, { recursive: true, force: true })
  })
  const errors = t.mock.method(console, "error", () => {})
  const config = {
    backend: "fake",
    agents: { fake: { command: "fake", args: [], enabled: true, model: "default", options: { mode: "read-only" } } },
    turn_timeout_seconds: 0,
    initial_prompt: "首次",
    wait_seconds: 1,
    max_wait_seconds: 2,
  }
  const events = new EventEmitter()
  const runs = []
  const messages = []
  const path = (id) => join(directory, "workers", id + ".json")
  const raw = (id) => readFileSync(path(id), "utf8")
  async function notify(session, text) {
    const id = text.match(/w_[a-f0-9]{8}/)[0]
    messages.push({ session, text, saved: JSON.parse(raw(id)) })
    events.emit("sent")
    if (session === "host_b") throw new Error("PRIVATE_DELIVERY")
  }
  const executor = {
    async run(input) {
      const started = Promise.withResolvers()
      const finish = Promise.withResolvers()
      const id = input.sessionID ?? `native_${runs.length}`
      runs.push({ input, id, started, finish })
      await executor.gate
      if (!input.sessionID) await input.onSession(id)
      await input.onSession(id, { ...input.profile.options, model: input.profile.model })
      input.onProgress("tool_call")
      started.resolve()
      return finish.promise
    },
  }
  const host = () => createAssignments(async () => config, notify, executor)
  const create = { directory, prompt: "检查", hostSessionID: "host_a", model: "selected" }
  async function finish(value) {
    const sent = once(events, "sent")
    const run = runs.at(-1)
    await run.started.promise
    if (value instanceof Error) run.finish.reject(value)
    else run.finish.resolve(value)
    await sent
    return messages.at(-1)
  }
  return { host, create, config, executor, events, errors, runs, messages, finish, path, raw }
}

test("派活先保存原生身份，提醒及通知归本轮宿主，续派固定档案和实际选择", async (t) => {
  const { host, create, config, runs, messages, finish, errors, raw } = await fixture(t)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const a = host(),
    b = host()
  await assert.rejects(a.dispatch({ ...create, harness: "missing" }))
  await assert.rejects(a.dispatch({ ...create, prompt: "Authorization: Basic PRIVATE_PROMPT" }))
  assert.equal(runs.length, 0)
  const first = await a.dispatch(create)
  const worker = first.worker.id
  await runs[0].started.promise
  assert.equal(first.stillRunning, true)
  assert.equal(runs[0].input.prompt, "首次\n\n检查")
  assert.ok(!Object.hasOwn(runs[0].input, "hostSessionID"))
  const active = (await b.viewWorker(worker)).worker
  assert.equal(active.workerSessionID, runs[0].id)
  assert.deepEqual(active.effective, { mode: "read-only", model: "selected" })
  assert.equal(active.turns[0].text, create.prompt)
  const watch = { worker, hostSessionID: "host_a" }
  await assert.rejects(b.watchWorker(watch))
  await assert.rejects(a.watchWorker({ ...watch, hostSessionID: "host_b" }))
  await a.watchWorker({ ...watch, afterSeconds: 1 })
  await a.watchWorker(watch)
  t.mock.timers.tick(59000)
  assert.equal(messages.length, 0)
  t.mock.timers.tick(1000)
  assert.equal(messages[0].session, "host_a")
  assert.equal(messages[0].saved.status, "running")
  assert.ok(messages[0].text.includes("tool_call"))
  t.mock.timers.tick(60000)
  assert.equal(messages.length, 1)
  assert.equal((await b.waitWorker(worker, 0)).stillRunning, true)
  const done = await finish("token: number\nBearer PRIVATE_KEY")
  assert.ok(!JSON.stringify(done).includes("PRIVATE_KEY"))
  assert.ok(done.saved.turns.at(-1).text.includes("token: number"))
  assert.equal((await a.watchWorker(watch)).reply, done.saved.turns.at(-1).text)
  assert.equal(first.worker.status, "running")

  const next = { worker, prompt: "再检查", hostSessionID: "host_b" }
  const before = raw(worker)
  await assert.rejects(a.dispatch({ ...next, model: "other" }))
  config.agents.fake.options.mode = "full"
  await assert.rejects(a.dispatch(next))
  config.agents.fake.options.mode = "read-only"
  assert.equal(raw(worker), before)
  const results = await Promise.allSettled([a.dispatch(next), b.dispatch(next)])
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1)
  assert.equal(runs.length, 2)
  await runs[1].started.promise
  assert.equal(runs[1].input.prompt, next.prompt)
  assert.equal(runs[1].input.sessionID, active.workerSessionID)
  assert.deepEqual(runs[1].input.effective, active.effective)
  assert.deepEqual(runs[1].input.profile, runs[0].input.profile)
  await assert.rejects(saveWorkerTurn(active))
  const failed = await finish(new WorkerExecutionError("本轮已结束"))
  assert.equal(failed.session, "host_b")
  assert.equal(failed.saved.settlement, "confirmed")
  assert.ok(!JSON.stringify(errors.mock.calls).includes("PRIVATE_DELIVERY"))
  assert.equal((await a.dispatch(next)).worker.settlement, undefined)
  assert.equal((await finish("完成")).saved.status, "done")
})

test("超时等待原生收尾，未确认及旧记录在锁内仍拒绝续派，迟到事件不能改写", async (t) => {
  const { host, create, config, runs, finish, raw, path } = await fixture(t)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  config.turn_timeout_seconds = 1
  const a = host(),
    b = host()
  const {
    worker: { id },
  } = await a.dispatch(create)
  await runs[0].started.promise
  t.mock.timers.tick(1000)
  assert.ok(runs[0].input.signal.aborted)
  assert.equal((await loadWorker(id)).status, "running")
  const report = await finish(new Error("PRIVATE_STDERR"))
  assert.ok(!JSON.stringify(report).includes("PRIVATE_"))
  assert.equal(report.saved.settlement, "unconfirmed")
  assert.equal((await b.viewWorker(id)).lastReply, undefined)
  const old = raw(id)
  const next = { worker: id, prompt: "不得重投" }
  await assert.rejects(b.dispatch(next))
  await assert.rejects(b.waitWorker(id, 0))
  await assert.rejects(runs[0].input.onSession("late"))
  assert.equal(raw(id), old)
  const stale = {
    ...report.saved,
    status: "running",
    settlement: undefined,
    turns: [...report.saved.turns, { role: "host", text: next.prompt, at: 42 }],
  }
  await assert.rejects(claimWorkerTurn(stale))
  for (const status of ["done", "failed", "running"]) {
    const legacy = {
      id,
      status,
      title: "旧记录",
      directory: create.directory,
      threadID: "old",
      turns: report.saved.turns,
    }
    await writeFile(path(id), JSON.stringify(legacy))
    assert.equal((await b.viewWorker(id)).worker.threadID, "old")
    await assert.rejects(b.dispatch(next))
    await assert.rejects(claimWorkerTurn(stale))
    assert.equal(raw(id), JSON.stringify(legacy))
  }
  assert.equal(runs.length, 1)
})

test("写入失败不重投，保留外部锁和临时目录，通知仍带会话身份", async (t) => {
  const { host, create, runs, executor, events, finish, messages, path, raw } = await fixture(t)
  const a = host()
  const { worker } = await a.dispatch(create)
  await runs[0].started.promise
  const file = path(worker.id)
  await mkdir(file + ".tmp")
  const done = await finish("完成\nAuthorization: Basic PRIVATE_AUTH")
  assert.equal(done.saved.status, "running")
  assert.ok(!done.text.includes("PRIVATE_AUTH"))
  assert.ok(done.text.includes(runs[0].id))
  assert.ok((await stat(file + ".tmp")).isDirectory())
  await assert.rejects(a.dispatch({ worker: worker.id, prompt: "未保存终态不能重做" }))
  const original = raw(worker.id)
  await assert.rejects(createWorker(worker))
  assert.equal(raw(worker.id), original)
  const invalid = { ...worker, id: "w_00000000", extra: 1n }
  await assert.rejects(createWorker(invalid), TypeError)
  assert.ok(!(await readdir(join(create.directory, "workers"))).some((f) => f.startsWith(invalid.id)))
  await writeFile(file + ".dispatch", "foreign", { flag: "wx" })
  await assert.rejects(createWorker(worker))
  assert.equal(readFileSync(file + ".dispatch", "utf8"), "foreign")
  const gate = Promise.withResolvers()
  executor.gate = gate.promise
  const blocked = await a.dispatch(create)
  await mkdir(path(blocked.worker.id) + ".tmp")
  const sent = once(events, "sent")
  gate.resolve()
  await sent
  assert.equal(messages.at(-1).saved.workerSessionID, undefined)
  assert.ok(messages.at(-1).text.includes(runs[1].id))
  assert.equal(runs.length, 2)
})
