/** 力工：host 通过它把活派给 worker（Codex CLI），再等回话。 */

import { Codex, type ThreadOptions } from "@openai/codex-sdk"
import { clampWait, composePrompt, loadConfig, type Config } from "./config.js"
import { listWorkers, loadWorker, newWorker, saveWorker, type Worker, type WorkerSettings } from "./store.js"

export interface DispatchInput {
  /** 派给 worker 的活：调查、实现、验证或审查，写清楚范围和限制。 */
  prompt: string
  /** 新力工时必填：worker 在哪个项目目录干活。 */
  directory?: string
  /** 接着同一个力工说。 */
  worker?: string
  /** 新力工的标题；不填就从第一句话里截。 */
  title?: string
  /** 这次最多同步等多少秒；0 表示派完就返回。默认 20，最多 300。 */
  waitSeconds?: number
}

export interface DispatchResult {
  worker: Worker
  reply?: string
  stillRunning: boolean
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** 本进程里正在跑的活；跨进程的状态以磁盘上的记录为准。 */
const running = new Map<string, Promise<void>>()

function summarize(text: string): string {
  const first = text.trim().split(/\r?\n/)[0] ?? ""
  return first.length > 40 ? first.slice(0, 40) + "…" : first || "未命名力工"
}

/** 从配置里取一份力工权限快照（创建力工时写入记录）。 */
function snapshotOf(config: Config): WorkerSettings {
  const codex = config.worker_agent.codex
  return {
    model: codex.model,
    sandboxMode: codex.sandbox_mode,
    approvalPolicy: codex.approval_policy,
    skipGitRepoCheck: codex.skip_git_repo_check,
  }
}

/** 默认权限在配置里（worker_agent.codex）：在项目目录里能改文件、跑命令，但不向人申请审批（无人值守）。 */
function threadOptions(worker: Worker, settings: WorkerSettings): ThreadOptions {
  return {
    workingDirectory: worker.directory,
    skipGitRepoCheck: settings.skipGitRepoCheck,
    sandboxMode: settings.sandboxMode,
    approvalPolicy: settings.approvalPolicy,
    ...(settings.model ? { model: settings.model } : {}),
  }
}

function startTurn(worker: Worker, prompt: string, settings: WorkerSettings, timeoutSeconds: number): void {
  const codex = new Codex()
  const promise = (async () => {
    try {
      const options = threadOptions(worker, settings)
      const thread = worker.threadID ? codex.resumeThread(worker.threadID, options) : codex.startThread(options)
      const turnOptions = timeoutSeconds > 0 ? { signal: AbortSignal.timeout(timeoutSeconds * 1000) } : {}
      const turn = await thread.run(prompt, turnOptions)
      if (thread.id) worker.threadID = thread.id
      worker.turns.push({ role: "worker", text: turn.finalResponse.trim(), at: Date.now() })
      worker.status = "done"
    } catch (error) {
      worker.error = (error as Error).message
      worker.status = "failed"
    }
    await saveWorker(worker)
  })()
  running.set(worker.id, promise)
  void promise.finally(() => running.delete(worker.id))
}

function lastHostAt(worker: Worker): number | undefined {
  for (let i = worker.turns.length - 1; i >= 0; i--) {
    if (worker.turns[i].role === "host") return worker.turns[i].at
  }
  return undefined
}

function workerReply(worker: Worker, since: number): string | undefined {
  return worker.turns.find((turn) => turn.role === "worker" && turn.at >= since)?.text
}

/** 轮询磁盘上的力工记录，直到这一轮有回话、失败或超时。 */
async function waitForWorker(workerID: string, since: number, timeoutMs: number): Promise<DispatchResult> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const worker = await loadWorker(workerID)
    if (!worker) throw new Error(`没有这个力工：${workerID}`)
    const reply = workerReply(worker, since)
    if (reply !== undefined) return { worker, reply, stillRunning: false }
    if (worker.status === "failed") throw new Error(`worker 这轮失败了：${worker.error ?? "未知错误"}`)
    if (Date.now() >= deadline) return { worker, stillRunning: true }
    await sleep(Math.min(300, Math.max(1, deadline - Date.now())))
  }
}

export async function dispatch(input: DispatchInput): Promise<DispatchResult> {
  const prompt = input.prompt.trim()
  if (!prompt) throw new Error("prompt 不能是空的")
  const config = await loadConfig()
  const workerConfig = config.worker_agent

  let worker: Worker | undefined
  if (input.worker) {
    worker = await loadWorker(input.worker)
    if (!worker) throw new Error(`没有这个力工：${input.worker}`)
    if (worker.status === "running") throw new Error(`力工 ${worker.id} 还在干活，等它这一轮结束再派`)
  } else {
    if (!input.directory) throw new Error("新力工需要 directory：worker（劳务派遣）在哪个项目目录干活")
    worker = newWorker(input.directory, input.title || summarize(prompt))
    worker.settings = snapshotOf(config)
  }
  // 初始提示词只在新线程的第一句话前面带一次，不记进力工轮次。
  const firstPrompt = worker.threadID ? prompt : composePrompt(workerConfig.initial_prompt, prompt)

  const sentAt = Date.now()
  worker.turns.push({ role: "host", text: prompt, at: sentAt })
  worker.status = "running"
  worker.error = undefined
  await saveWorker(worker)

  startTurn(worker, firstPrompt, worker.settings ?? snapshotOf(config), workerConfig.turn_timeout_seconds)
  return waitForWorker(
    worker.id,
    sentAt,
    clampWait(input.waitSeconds, workerConfig.dispatch_wait_seconds, workerConfig.max_wait_seconds) * 1000,
  )
}

/** 继续等某个力工这一轮的回话。 */
export async function waitWorker(workerID: string, waitSeconds?: number): Promise<DispatchResult> {
  const worker = await loadWorker(workerID)
  if (!worker) throw new Error(`没有这个力工：${workerID}`)
  const since = lastHostAt(worker) ?? worker.createdAt
  const known = workerReply(worker, since)
  if (known !== undefined) return { worker, reply: known, stillRunning: false }
  if (worker.status === "failed") throw new Error(`worker 这轮失败了：${worker.error ?? "未知错误"}`)
  const workerConfig = (await loadConfig()).worker_agent
  return waitForWorker(
    workerID,
    since,
    clampWait(waitSeconds, workerConfig.wait_seconds, workerConfig.max_wait_seconds) * 1000,
  )
}

export interface WorkerView {
  worker: Worker
  lastPrompt?: string
  lastReply?: string
}

export async function viewWorker(workerID: string): Promise<WorkerView> {
  const worker = await loadWorker(workerID)
  if (!worker) throw new Error(`没有这个力工：${workerID}`)
  const host = [...worker.turns].reverse().find((turn) => turn.role === "host")
  const workerTurn = [...worker.turns].reverse().find((turn) => turn.role === "worker")
  return { worker, lastPrompt: host?.text, lastReply: workerTurn?.text }
}

export async function recentWorkers(limit = 10): Promise<Worker[]> {
  return (await listWorkers()).slice(0, Math.min(Math.max(limit, 1), 50))
}
