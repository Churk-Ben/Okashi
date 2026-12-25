import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter, once } from "node:events"
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Codex } from "@openai/codex-sdk"
import { HostSession } from "../dist/host/session.js"
import { loadConfig } from "../dist/entrypoints/config.js"
import { createNotifyHost } from "../dist/host/notify.js"
import { codexWorkerProvider } from "../dist/providers/codex.js"
import { opencodeWorkerProvider } from "../dist/providers/opencode.js"
import { claimWorkerTurn, createWorker, loadWorker, saveWorkerTurn } from "../dist/host/store.js"
import { createAssignments } from "../dist/host/assignments.js"

const assignments = () =>
  createAssignments(
    async () => (await loadConfig()).worker_agent,
    createNotifyHost(async () => (await loadConfig()).host_agent),
    codexWorkerProvider,
    opencodeWorkerProvider,
  )
const { dispatch, recentWorkers, viewWorker, waitWorker, watchWorker } = assignments()

const modelErrorEvent = {
  type: "error",
  message: JSON.stringify({ error: { code: "model_not_found", message: "PRIVATE_MODEL" } }),
}

async function fixture(t, beforeIdentity) {
  const home = await mkdtemp(join(tmpdir(), "okashi-worker-"))
  const oldHome = process.env.OKASHI_HOME
  const oldConfig = process.env.OKASHI_CONFIG
  process.env.OKASHI_HOME = home
  process.env.OKASHI_CONFIG = join(home, "config.toml")
  t.after(async () => {
    if (oldHome === undefined) delete process.env.OKASHI_HOME
    else process.env.OKASHI_HOME = oldHome
    if (oldConfig === undefined) delete process.env.OKASHI_CONFIG
    else process.env.OKASHI_CONFIG = oldConfig
    await rm(home, { recursive: true, force: true })
  })
  const errors = t.mock.method(console, "error", () => {})
  const messages = []
  const events = new EventEmitter()
  const runs = []
  let nextThread = 1
  const thread = (id, options) => {
    const threadID = id ?? `thread_${nextThread++}`
    return {
      id: threadID,
      async runStreamed(input, { signal }) {
        runs.push({ id, threadID, input, options, signal })
        const next = once(events, "finish")
        async function* stream() {
          if (beforeIdentity) await beforeIdentity()
          yield { type: "thread.started", thread_id: threadID }
          yield { type: "turn.started" }
          yield { type: "item.started", item: { type: "command_execution", command: "PRIVATE_COMMAND" } }
          events.emit("started")
          const [text] = await next
          if (text instanceof Error) throw text
          if (Array.isArray(text)) {
            yield* text
            return
          }
          if (text && typeof text === "object") {
            yield { type: "turn.failed", error: text }
            return
          }
          if (!text) {
            yield { type: "turn.failed", error: { message: "PRIVATE_ERROR" } }
            return
          }
          yield { type: "item.completed", item: { type: "agent_message", text: "PRIVATE_INTERMEDIATE" } }
          yield { type: "item.completed", item: { type: "agent_message", text } }
          yield { type: "turn.completed" }
        }
        return { events: stream() }
      },
    }
  }
  t.mock.method(Codex.prototype, "startThread", (options) => thread(undefined, options))
  t.mock.method(Codex.prototype, "resumeThread", thread)
  t.mock.method(HostSession, "connect", async () => ({
    async prompt(session, text) {
      const id = text.match(/w_[0-9a-f]{8}/)[0]
      const saved = JSON.parse(readFileSync(join(home, "workers", id + ".json"), "utf8"))
      messages.push({ session, text, saved })
      events.emit("sent")
      if (session === "host_b") throw new Error("PRIVATE_DELIVERY")
    },
  }))
  async function finish(text) {
    const sent = once(events, "sent")
    events.emit("finish", text)
    await sent
    return messages.at(-1)
  }
  return { messages, events, runs, finish, errors }
}

test("按轮派活、提醒和回传，续派沿用线程和权限快照，旧记录回退当前配置", async (t) => {
  const { messages, events, runs, finish, errors } = await fixture(t)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const create = { directory: "E:/fake/project", prompt: "检查" }
  await assert.rejects(dispatch({ ...create, harness: "unknown" }))
  await assert.rejects(dispatch({ ...create, model: "  " }))
  await assert.rejects(dispatch({ ...create, harness: "opencode", model: "provider/model" }))
  const started = once(events, "started")
  const first = await dispatch({
    prompt: "先查启动为什么慢。",
    directory: "E:/fake/project",
    hostSessionID: "host_a",
  })
  await started
  const worker = first.worker.id
  const a = { worker, hostSessionID: "host_a" }
  const b = { worker, hostSessionID: "host_b" }
  assert.equal(first.stillRunning, true)
  assert.equal(first.worker.harness, "codex")
  const active = (await viewWorker(worker)).worker
  assert.equal(active.status, "running")
  assert.equal(active.threadID, "thread_1")
  assert.equal(first.worker.turns[0].text, "先查启动为什么慢。")
  assert.equal(runs[0].id, undefined)
  assert.match(runs[0].input, /力工（worker/)
  assert.match(runs[0].input, /先查启动为什么慢。/)
  assert.deepEqual(first.worker.settings, {
    model: "",
    sandboxMode: "workspace-write",
    approvalPolicy: "never",
    skipGitRepoCheck: true,
  })
  assert.deepEqual(runs[0].options, {
    workingDirectory: first.worker.directory,
    sandboxMode: "workspace-write",
    approvalPolicy: "never",
    skipGitRepoCheck: true,
  })
  await assert.rejects(watchWorker({ worker }))
  await assert.rejects(watchWorker({ ...a, afterSeconds: 0 }))
  const other = assignments()
  await assert.rejects(other.watchWorker(a))
  await Promise.all([watchWorker({ ...a, afterSeconds: 1 }), watchWorker(a)])
  await assert.rejects(watchWorker({ ...b, cancel: true }))
  t.mock.timers.tick(59000)
  assert.equal(messages.length, 0)
  const reminder = once(events, "sent")
  t.mock.timers.tick(1000)
  await reminder
  assert.equal(messages[0].session, "host_a")
  assert.equal(messages[0].saved.status, "running")
  assert.ok(messages[0].text.includes("item.started"))
  assert.ok(messages[0].text.includes("command_execution"))
  assert.ok(!messages[0].text.includes("PRIVATE_COMMAND"))
  t.mock.timers.tick(60000)
  assert.equal((await waitWorker(worker, 0)).stillRunning, true)
  await watchWorker(a)
  const report = "Basic usage\ntoken: number\nsecret: boolean"
  const done = await finish([
    modelErrorEvent,
    { type: "item.completed", item: { type: "agent_message", text: "PRIVATE_INTERMEDIATE" } },
    { type: "item.completed", item: { type: "agent_message", text: `${report}\nBearer PRIVATE_KEY` } },
    { type: "turn.completed" },
  ])
  assert.equal(done.session, "host_a")
  assert.equal(done.saved.status, "done")
  assert.ok(done.text.includes(report))
  assert.ok(done.saved.turns.at(-1).text.includes(report))
  assert.ok(!JSON.stringify(done).includes("PRIVATE_INTERMEDIATE"))
  assert.ok(!JSON.stringify(done).includes("PRIVATE_KEY"))
  assert.equal((await watchWorker(a)).reply, done.saved.turns.at(-1).text)
  assert.equal(first.worker.status, "running")
  assert.equal(done.saved.threadID, "thread_1")

  await writeFile(
    process.env.OKASHI_CONFIG,
    `[worker_agent]
backend = "opencode"
initial_prompt = "配置变更后的首轮提示"
[worker_agent.codex]
model = "fake-model"
sandbox_mode = "read-only"
approval_policy = "on-request"
skip_git_repo_check = false
`,
  )
  await assert.rejects(dispatch({ ...create, model: "missing-provider" }))
  const next = { ...b, prompt: "再修掉重复读取。" }
  await assert.rejects(dispatch({ ...next, model: "fake-model" }))
  const results = await Promise.allSettled([dispatch(next), other.dispatch(next)])
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1)
  assert.equal(runs.length, 2)
  assert.equal(runs[1].id, done.saved.threadID)
  assert.equal(runs[1].input, next.prompt)
  assert.deepEqual(runs[1].options, runs[0].options)
  const path = join(process.env.OKASHI_HOME, "workers", worker + ".json")
  const current = readFileSync(path, "utf8")
  await assert.rejects(saveWorkerTurn({ ...first.worker, threadID: done.saved.threadID }))
  assert.equal(readFileSync(path, "utf8"), current)
  await assert.rejects(watchWorker(a))
  const owner = results[0].status === "fulfilled" ? watchWorker : other.watchWorker
  await Promise.all([owner(b), owner({ ...b, cancel: true })])
  await owner({ ...b, cancel: true })
  t.mock.timers.tick(60000)
  assert.equal((await waitWorker(worker, 0)).stillRunning, true)
  assert.equal(messages.length, 2)
  const failed = await finish()
  assert.equal(failed.session, "host_b")
  assert.equal(failed.saved.status, "failed")
  assert.equal(failed.saved.settlement, "confirmed")
  assert.equal(failed.saved.threadID, done.saved.threadID)
  assert.deepEqual(failed.saved.settings, done.saved.settings)
  assert.ok(failed.saved.error)
  assert.ok(!JSON.stringify(failed).includes("PRIVATE_ERROR"))
  assert.equal((await watchWorker(b)).worker.status, "failed")
  await assert.rejects(watchWorker(a))
  await assert.rejects(waitWorker(worker, 0))
  assert.equal(errors.mock.callCount(), 1)
  const log = errors.mock.calls[0].arguments.join(" ")
  assert.ok(log.includes(worker))
  assert.ok(!log.includes("PRIVATE_DELIVERY"))

  t.mock.timers.reset()
  const legacyFailed = await loadWorker(worker)
  delete legacyFailed.settlement
  const writeFixture = (record) => writeFile(path, JSON.stringify(record))
  await writeFixture(legacyFailed)
  const oldFailure = readFileSync(path, "utf8")
  const stale = structuredClone(failed.saved)
  stale.status = "running"
  stale.settlement = undefined
  stale.turns.push({ role: "host", text: "旧快照续派", at: Date.now() })
  await assert.rejects(claimWorkerTurn(stale))
  await assert.rejects(dispatch({ worker, prompt: "核对旧失败记录" }))
  assert.equal(readFileSync(path, "utf8"), oldFailure)
  assert.equal(runs.length, 2)

  // 隔离夹具还原已确认的失败，验证正常续派，再以成功结果模拟旧 done 记录。
  await writeFixture(failed.saved)
  const resumed = await dispatch({ worker, prompt: "确认收尾后复核", hostSessionID: "host_a" })
  assert.equal(resumed.worker.settlement, undefined)
  assert.equal(resumed.worker.error, undefined)
  assert.equal(runs[2].id, failed.saved.threadID)
  assert.equal((await finish("已确认收尾并复核")).saved.status, "done")
  const legacy = await loadWorker(worker)
  delete legacy.harness
  delete legacy.settings
  delete legacy.settlement
  await writeFixture(legacy)
  const third = await dispatch({ worker, prompt: "复核" })
  assert.equal(third.worker.opencodeSession, undefined)
  assert.equal(third.worker.settings, undefined)
  assert.equal(third.worker.harness, undefined)
  assert.equal(runs[3].id, done.saved.threadID)
  assert.equal(runs[3].input, "复核")
  assert.deepEqual(runs[3].options, {
    workingDirectory: first.worker.directory,
    model: "fake-model",
    sandboxMode: "read-only",
    approvalPolicy: "on-request",
    skipGitRepoCheck: false,
  })
  await assert.rejects(watchWorker(b))
  events.emit("finish", "复核完毕")
  assert.equal((await waitWorker(worker, 2)).reply, "复核完毕")
  const view = await viewWorker(worker)
  assert.equal(view.lastPrompt, "复核")
  assert.equal(view.lastReply, "复核完毕")
  assert.equal(view.worker.settings, undefined)
  assert.deepEqual(await recentWorkers(), [view.worker])
  assert.equal(messages.length, 4)

  view.worker.status = "failed"
  view.worker.settlement = "confirmed"
  delete view.worker.threadID
  await writeFixture(view.worker)
  await assert.rejects(dispatch({ worker, prompt: "Codex 失败缺少原生 ID，不能静默重建" }))
  assert.equal(runs.length, 4)
  view.worker.harness = "opencode"
  view.worker.settings = { agent: "", model: "" }
  await writeFixture(view.worker)
  await assert.rejects(dispatch({ worker, prompt: "核对缺少原生 ID 的失败记录" }))
  view.worker.harness = "unknown"
  await writeFixture(view.worker)
  await assert.rejects(dispatch({ worker, prompt: "核对未知 Harness 记录" }))
})

test("执行超时持久阻断续派，迟到事件不改写终态或另建力工的结果", async (t) => {
  const { events, messages, runs, finish } = await fixture(t)
  await writeFile(process.env.OKASHI_CONFIG, "[worker_agent]\nturn_timeout_seconds = 1\n")
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const started = once(events, "started")
  const first = await dispatch({ directory: "E:/fake/project", prompt: "检查", hostSessionID: "host_a" })
  await started
  const a = { worker: first.worker.id, hostSessionID: "host_a" }
  await watchWorker({ ...a, afterSeconds: 2 })
  const sent = once(events, "sent")
  t.mock.timers.tick(1000)
  await sent
  assert.equal(runs[0].signal.aborted, true)
  assert.equal(messages[0].saved.status, "failed")
  assert.equal(messages[0].saved.settlement, "unconfirmed")
  assert.equal(messages[0].saved.threadID, "thread_1")
  assert.ok(messages[0].saved.error)
  assert.ok(messages[0].text.includes(messages[0].saved.error))
  const path = join(process.env.OKASHI_HOME, "workers", a.worker + ".json")
  const timedOut = readFileSync(path, "utf8")
  t.mock.timers.tick(1000)
  await assert.rejects(dispatch({ ...a, prompt: "核对已执行的操作" }))
  const candidate = structuredClone(messages[0].saved)
  candidate.status = "running"
  candidate.settlement = undefined
  candidate.turns.push({ role: "host", text: "不能绕过磁盘收尾状态", at: Date.now() })
  await assert.rejects(claimWorkerTurn(candidate))
  assert.equal(runs.length, 1)
  const freshStarted = once(events, "started")
  const fresh = await dispatch({
    directory: first.worker.directory,
    prompt: "独立核对已有操作",
    hostSessionID: "host_a",
  })
  await freshStarted
  assert.notEqual(runs[1].threadID, runs[0].threadID)
  const done = await finish("已核对")
  assert.equal(done.saved.id, fresh.worker.id)
  assert.equal(done.saved.status, "done")
  assert.equal(done.saved.error, undefined)
  assert.equal((await waitWorker(fresh.worker.id, 0)).reply, "已核对")
  await assert.rejects(waitWorker(a.worker, 0))
  assert.equal(readFileSync(path, "utf8"), timedOut)
  assert.equal(messages.length, 2)
})

test("Codex 模型覆盖保留权限，保存失败仍通知，已知失败给安全提示且不猜测未知错误", async (t) => {
  let identityGate
  const { messages, events, runs, finish } = await fixture(t, () => identityGate)
  const create = {
    directory: "E:/fake/project",
    prompt: "检查",
    hostSessionID: "host_a",
    harness: "codex",
    model: "chosen-model",
  }
  const started = once(events, "started")
  const { worker } = await dispatch(create)
  await started
  assert.equal(worker.settings.model, "chosen-model")
  assert.deepEqual(runs[0].options, {
    workingDirectory: create.directory,
    model: "chosen-model",
    sandboxMode: "workspace-write",
    approvalPolicy: "never",
    skipGitRepoCheck: true,
  })
  // 用同名目录阻止写入终态临时文件，保留磁盘上的运行记录。
  await mkdir(join(process.env.OKASHI_HOME, "workers", worker.id + ".json.tmp"))
  const done = await finish("检查完成\nAuthorization: Basic PRIVATE_AUTH")
  assert.equal(messages.length, 1)
  assert.equal(done.session, "host_a")
  assert.equal(done.saved.status, "running")
  assert.ok(done.text.includes("检查完成"))
  assert.ok(!done.text.includes("PRIVATE_AUTH"))
  assert.equal((await stat(join(process.env.OKASHI_HOME, "workers", worker.id + ".json.tmp"))).isDirectory(), true)
  await assert.rejects(dispatch({ worker: worker.id, prompt: "未保存终态不能重做" }))

  const failures = [
    new Error("PRIVATE_STDERR: model_not_found 只是命令输出，无法判断模型状态"),
    Object.assign(new Error("PRIVATE_BINARY"), { code: "ENOENT", syscall: "spawn codex" }),
    [modelErrorEvent, { type: "turn.failed", error: { message: "PRIVATE_FAILURE" } }],
    [modelErrorEvent],
    // 部分正文后的流错误即使正常 EOF，也不能作为成功回复交付。
    [{ type: "item.completed", item: { type: "agent_message", text: "PRIVATE_PARTIAL_REPLY" } }, modelErrorEvent],
  ]
  const reasons = []
  for (const failure of failures) {
    const dispatched = await dispatch(create)
    const reported = await finish(failure)
    assert.equal(reported.saved.status, "failed")
    assert.equal(reported.saved.settlement, failure instanceof Error ? "unconfirmed" : "confirmed")
    assert.equal(reported.session, "host_a")
    assert.ok(!JSON.stringify(reported).includes("PRIVATE_"))
    const view = await viewWorker(dispatched.worker.id)
    assert.equal(view.worker.error, reported.saved.error)
    assert.equal(view.lastReply, undefined)
    reasons.push(reported.saved.error)
  }
  assert.equal(new Set(reasons).size, 3)
  assert.equal(reasons.at(-1), reasons.at(-2))

  const saved = messages.at(-1).saved
  const directory = join(process.env.OKASHI_HOME, "workers")
  const path = join(directory, saved.id + ".json")
  const beforeFailure = readFileSync(path, "utf8")
  await assert.rejects(createWorker(saved))
  assert.equal(readFileSync(path, "utf8"), beforeFailure)
  const invalid = { ...saved, id: "w_00000000", extra: 1n }
  await assert.rejects(createWorker(invalid), TypeError)
  const files = await readdir(directory)
  assert.ok(!files.some((file) => file.startsWith(invalid.id)))
  const lock = path + ".dispatch"
  await writeFile(lock, "PRIVATE_LOCK", { flag: "wx" })
  await assert.rejects(createWorker(saved))
  assert.equal(readFileSync(lock, "utf8"), "PRIVATE_LOCK")
  await rm(lock)

  let releaseIdentity
  identityGate = new Promise((resolve) => {
    releaseIdentity = resolve
  })
  const count = runs.length
  const blocked = await dispatch(create)
  const foreign = join(directory, blocked.worker.id + ".json.tmp")
  await mkdir(foreign)
  const sent = once(events, "sent")
  releaseIdentity()
  await sent
  const checkpointFailure = messages.at(-1)
  assert.equal(checkpointFailure.saved.status, "running")
  assert.equal(checkpointFailure.saved.threadID, undefined)
  assert.equal(runs.at(-1).signal.aborted, true)
  assert.ok(checkpointFailure.text.includes(runs.at(-1).threadID))
  assert.equal((await stat(foreign)).isDirectory(), true)
  await assert.rejects(dispatch({ worker: blocked.worker.id, prompt: "检查点失败不能重投" }))
  assert.equal(runs.length, count + 1)
})
