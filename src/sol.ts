/** 力工：Astra 通过它把活派给 Codex CLI 里的 Sol，再等 Sol 回话。 */

import { Codex, type ThreadOptions } from "@openai/codex-sdk"
import { listWorkers, loadWorker, newWorker, saveWorker, type Worker } from "./store.js"

export interface DispatchInput {
  /** 派给 Sol 的活：调查、实现、验证或审查，写清楚范围和限制。 */
  prompt: string
  /** 新力工时必填：Sol 在哪个项目目录干活。 */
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

function clampSeconds(value: number | undefined, fallback: number): number {
  if (value === undefined || Number.isNaN(value)) return fallback
  return Math.min(Math.max(value, 0), 300)
}

function summarize(text: string): string {
  const first = text.trim().split(/\r?\n/)[0] ?? ""
  return first.length > 40 ? first.slice(0, 40) + "…" : first || "未命名力工"
}

/**
 * 力工的默认权限：在项目目录里可以改文件、跑命令，但不向人申请审批（无人值守），
 * 出了沙箱的命令会被拒而不是挂在那里等确认。
 */
function threadOptions(directory: string): ThreadOptions {
  return {
    workingDirectory: directory,
    skipGitRepoCheck: true,
    sandboxMode: "workspace-write",
    approvalPolicy: "never",
  }
}

function startTurn(worker: Worker, prompt: string): void {
  const codex = new Codex()
  const promise = (async () => {
    try {
      const options = threadOptions(worker.directory)
      const thread = worker.threadID
        ? codex.resumeThread(worker.threadID, options)
        : codex.startThread(options)
      const turn = await thread.run(prompt)
      if (thread.id) worker.threadID = thread.id
      worker.turns.push({ role: "sol", text: turn.finalResponse.trim(), at: Date.now() })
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

function lastAstraAt(worker: Worker): number | undefined {
  for (let i = worker.turns.length - 1; i >= 0; i--) {
    if (worker.turns[i].role === "astra") return worker.turns[i].at
  }
  return undefined
}

function solReply(worker: Worker, since: number): string | undefined {
  return worker.turns.find((turn) => turn.role === "sol" && turn.at >= since)?.text
}

/** 轮询磁盘上的力工记录，直到这一轮有回话、失败或超时。 */
async function waitForSol(workerID: string, since: number, timeoutMs: number): Promise<DispatchResult> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const worker = await loadWorker(workerID)
    if (!worker) throw new Error(`没有这个力工：${workerID}`)
    const reply = solReply(worker, since)
    if (reply !== undefined) return { worker, reply, stillRunning: false }
    if (worker.status === "failed") throw new Error(`Sol 这轮失败了：${worker.error ?? "未知错误"}`)
    if (Date.now() >= deadline) return { worker, stillRunning: true }
    await sleep(Math.min(300, Math.max(1, deadline - Date.now())))
  }
}

export async function dispatch(input: DispatchInput): Promise<DispatchResult> {
  const prompt = input.prompt.trim()
  if (!prompt) throw new Error("prompt 不能是空的")

  let worker: Worker | undefined
  if (input.worker) {
    worker = await loadWorker(input.worker)
    if (!worker) throw new Error(`没有这个力工：${input.worker}`)
    if (worker.status === "running") throw new Error(`力工 ${worker.id} 还在干活，等它这一轮结束再派`)
  } else {
    if (!input.directory) throw new Error("新力工需要 directory：Sol 在哪个项目目录干活")
    worker = newWorker(input.directory, input.title || summarize(prompt))
  }

  const sentAt = Date.now()
  worker.turns.push({ role: "astra", text: prompt, at: sentAt })
  worker.status = "running"
  worker.error = undefined
  await saveWorker(worker)

  startTurn(worker, prompt)
  return waitForSol(worker.id, sentAt, clampSeconds(input.waitSeconds, 20) * 1000)
}

/** 继续等某个力工这一轮的回话。 */
export async function waitWorker(workerID: string, waitSeconds?: number): Promise<DispatchResult> {
  const worker = await loadWorker(workerID)
  if (!worker) throw new Error(`没有这个力工：${workerID}`)
  const since = lastAstraAt(worker) ?? worker.createdAt
  const known = solReply(worker, since)
  if (known !== undefined) return { worker, reply: known, stillRunning: false }
  if (worker.status === "failed") throw new Error(`Sol 这轮失败了：${worker.error ?? "未知错误"}`)
  return waitForSol(workerID, since, clampSeconds(waitSeconds, 60) * 1000)
}

export interface WorkerView {
  worker: Worker
  lastPrompt?: string
  lastReply?: string
}

export async function viewWorker(workerID: string): Promise<WorkerView> {
  const worker = await loadWorker(workerID)
  if (!worker) throw new Error(`没有这个力工：${workerID}`)
  const astra = [...worker.turns].reverse().find((turn) => turn.role === "astra")
  const sol = [...worker.turns].reverse().find((turn) => turn.role === "sol")
  return { worker, lastPrompt: astra?.text, lastReply: sol?.text }
}

export async function recentWorkers(limit = 10): Promise<Worker[]> {
  return (await listWorkers()).slice(0, Math.min(Math.max(limit, 1), 50))
}
