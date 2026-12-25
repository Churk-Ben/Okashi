import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter, once } from "node:events"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Codex } from "@openai/codex-sdk"
import { OpenCode } from "../dist/core/opencode.js"
import { loadWorker, saveWorker } from "../dist/core/store.js"
import { dispatch, recentWorkers, viewWorker, waitWorker, watchWorker } from "../dist/core/worker.js"

const modelErrorEvent = {
  type: "error",
  message: JSON.stringify({ error: { code: "model_not_found", message: "PRIVATE_MODEL" } }),
}

async function fixture(t) {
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
  const thread = (id, options) => ({
    id: id ?? "thread_1",
    async runStreamed(input, { signal }) {
      runs.push({ id, input, options, signal })
      const next = once(events, "finish")
      async function* stream() {
        yield { type: "thread.started", thread_id: id ?? "thread_1" }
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
  })
  t.mock.method(Codex.prototype, "startThread", (options) => thread(undefined, options))
  t.mock.method(Codex.prototype, "resumeThread", thread)
  t.mock.method(OpenCode, "connect", async () => ({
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
  const first = await dispatch({
    prompt: "先查启动为什么慢。",
    directory: "E:/fake/project",
    opencodeSession: "host_a",
  })
  const worker = first.worker.id
  const a = { worker, opencodeSession: "host_a" }
  const b = { worker, opencodeSession: "host_b" }
  assert.equal(first.stillRunning, true)
  assert.equal(first.worker.harness, "codex")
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
  const other = await import("../dist/core/worker.js?other")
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
  const legacy = await loadWorker(worker)
  delete legacy.harness
  delete legacy.settings
  await saveWorker(legacy)
  const third = await dispatch({ worker, prompt: "复核" })
  assert.equal(third.worker.opencodeSession, undefined)
  assert.equal(third.worker.settings, undefined)
  assert.equal(third.worker.harness, undefined)
  assert.equal(runs[2].id, done.saved.threadID)
  assert.equal(runs[2].input, "复核")
  assert.deepEqual(runs[2].options, {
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
  assert.equal(messages.length, 3)

  view.worker.harness = "opencode"
  view.worker.settings = { agent: "", model: "" }
  view.worker.status = "failed"
  await saveWorker(view.worker)
  await assert.rejects(dispatch({ worker, prompt: "核对缺少原生 ID 的失败记录" }))
  view.worker.harness = "unknown"
  await saveWorker(view.worker)
  await assert.rejects(dispatch({ worker, prompt: "核对未知 Harness 记录" }))
})

test("执行超时落盘后通知，迟到事件不能改写已续派的结果", async (t) => {
  const { events, messages, runs, finish } = await fixture(t)
  await writeFile(process.env.OKASHI_CONFIG, "[worker_agent]\nturn_timeout_seconds = 1\n")
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const started = once(events, "started")
  const first = await dispatch({ directory: "E:/fake/project", prompt: "检查", opencodeSession: "host_a" })
  await started
  const a = { worker: first.worker.id, opencodeSession: "host_a" }
  await watchWorker({ ...a, afterSeconds: 2 })
  const sent = once(events, "sent")
  t.mock.timers.tick(1000)
  await sent
  assert.equal(runs[0].signal.aborted, true)
  assert.equal(messages[0].saved.status, "failed")
  assert.equal(messages[0].saved.threadID, "thread_1")
  assert.ok(messages[0].saved.error)
  assert.ok(messages[0].text.includes(messages[0].saved.error))
  t.mock.timers.tick(1000)
  await dispatch({ ...a, prompt: "核对已执行的操作" })
  assert.equal(runs[1].id, messages[0].saved.threadID)
  assert.equal(runs[1].input, "核对已执行的操作")
  const done = await finish("已核对")
  assert.equal(done.saved.status, "done")
  assert.equal(done.saved.error, undefined)
  assert.equal((await waitWorker(a.worker, 0)).reply, "已核对")
  assert.equal(messages.length, 2)
})

test("Codex 模型覆盖保留权限，保存失败仍通知，已知失败给安全提示且不猜测未知错误", async (t) => {
  const { messages, runs, finish } = await fixture(t)
  const create = {
    directory: "E:/fake/project",
    prompt: "检查",
    opencodeSession: "host_a",
    harness: "codex",
    model: "chosen-model",
  }
  const { worker } = await dispatch(create)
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
    assert.equal(reported.session, "host_a")
    assert.ok(!JSON.stringify(reported).includes("PRIVATE_"))
    const view = await viewWorker(dispatched.worker.id)
    assert.equal(view.worker.error, reported.saved.error)
    assert.equal(view.lastReply, undefined)
    reasons.push(reported.saved.error)
  }
  assert.equal(new Set(reasons).size, 3)
  assert.equal(reasons.at(-1), reasons.at(-2))
})
