/** 力工：按轮派活、提醒和回传 Codex CLI 的执行结果。 */

import { Codex, type ThreadOptions } from "@openai/codex-sdk"
import { clampWait, composePrompt, loadConfig, type Config } from "./config.js"
import { triggerHost } from "./relay.js"
import {
  claimWorkerTurn,
  listWorkers,
  loadWorker,
  newWorker,
  saveWorker,
  type Worker,
  type WorkerSettings,
} from "./store.js"

export interface DispatchInput {
  /** 派给 worker 的活：调查、实现、验证或审查，写清楚范围和限制。 */
  prompt: string
  /** 新力工时必填：worker 在哪个项目目录干活。 */
  directory?: string
  /** 接着同一个力工说。 */
  worker?: string
  /** 新力工的标题；不填就从第一句话里截。 */
  title?: string
  /** 本轮派活的宿主 OpenCode 会话。 */
  opencodeSession?: string
}

export interface DispatchResult {
  worker: Worker
  reply?: string
  stillRunning: boolean
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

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

interface RunningTurn {
  worker: Worker
  startedAt: number
  number: number
  lastEvent?: { type: string; at: number }
  reminder?: NodeJS.Timeout
  saving?: Promise<void>
}

const running = new Map<string, RunningTurn>()

function notify(turn: RunningTurn, message: string): void {
  const { id, opencodeSession } = turn.worker
  if (!opencodeSession) return
  const text = `Okashi 力工 ${id} 第 ${turn.number} 轮（派活时间 ${turn.startedAt}，自动通知，请宿主核对）：\n${message}`
  // 投递异常可能含服务端返回的敏感信息，只记录力工和轮次。
  void triggerHost({ sessionID: opencodeSession }, text).catch(() => {
    console.error(`力工 ${id} 第 ${turn.number} 轮通知投递失败`)
  })
}

/** 只将事件类型和时间用于提醒。按 SDK run 的规则取最后一条助手消息。 */
async function runCodex(turn: RunningTurn, prompt: string, settings: WorkerSettings, signal: AbortSignal) {
  const { worker } = turn
  const codex = new Codex()
  const options = threadOptions(worker, settings)
  const thread = worker.threadID ? codex.resumeThread(worker.threadID, options) : codex.startThread(options)
  const { events } = await thread.runStreamed(prompt, { signal })
  let reply = ""
  for await (const event of events) {
    signal.throwIfAborted()
    const type = "item" in event ? `${event.type} (${event.item.type})` : event.type
    turn.lastEvent = { type, at: Date.now() }
    if (event.type === "thread.started") worker.threadID = event.thread_id
    if (event.type === "turn.started") reply = ""
    if (event.type === "item.completed" && event.item.type === "agent_message") reply = event.item.text
    if (event.type === "turn.failed") throw new Error("Codex 执行失败")
  }
  // 最终回复也可能引用命令输出，过滤常见认证头和密钥。
  return reply
    .trim()
    .replace(/(\bauthorization["']?[ \t]*[:=][ \t]*["']?(?:Bearer|Basic)[ \t]+)[\w+/._~=-]+/gi, "$1[已隐藏]")
    .replace(/\bBearer[ \t]+(?=[\w+/._~=-]*[\d_./+~-])[\w+/._~=-]{10,}/gi, "Bearer [已隐藏]")
    .replace(/\bsk-[a-zA-Z0-9_-]{16,}/g, "[已隐藏密钥]")
    .replace(
      /(\b(?:api[_-]?key|access[_-]?token|password|secret|token)["']?[ \t]*[:=][ \t]*["']?)(?=[\w+/._~=-]*\d)[\w+/._~=-]{16,}/gi,
      "$1[已隐藏]",
    )
}

async function execute(turn: RunningTurn, prompt: string, settings: WorkerSettings, timeoutSeconds: number) {
  const worker = turn.worker
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  let message: string
  try {
    const run = runCodex(turn, prompt, settings, controller.signal)
    const reply =
      timeoutSeconds > 0
        ? await Promise.race([
            run,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                controller.abort()
                reject(controller.signal.reason)
              }, timeoutSeconds * 1000)
            }),
          ])
        : await run
    worker.turns.push({ role: "worker", text: reply, at: Date.now() })
    worker.status = "done"
    message = `已完成，请验收。力工回话：\n${reply}`
  } catch {
    // SDK 异常可能包含整段 stderr、命令或认证信息。
    worker.error = controller.signal.aborted
      ? `Codex 执行超时（${timeoutSeconds} 秒），已请求中止，请先核实执行结果`
      : "Codex 执行失败，请核实执行结果"
    worker.status = "failed"
    message = worker.error
  } finally {
    clearTimeout(timer)
    clearTimeout(turn.reminder)
  }
  turn.saving = saveWorker(worker).catch(() => {
    message = `警告：终态保存失败，磁盘可能仍显示运行中，请核对后再处理。\n${message}`
    console.error(`力工 ${worker.id} 第 ${turn.number} 轮终态保存失败`)
  })
  await turn.saving
  if (running.get(worker.id) === turn) running.delete(worker.id)
  notify(turn, message)
}

function result(worker: Worker): DispatchResult {
  const last = worker.turns.at(-1)
  const reply = worker.status === "done" && last?.role === "worker" ? last.text : undefined
  return { worker, reply, stillRunning: worker.status === "running" }
}

async function requireWorker(id: string): Promise<Worker> {
  const worker = await loadWorker(id)
  if (!worker) throw new Error(`没有这个力工：${id}`)
  return worker
}

export async function dispatch(input: DispatchInput): Promise<DispatchResult> {
  const prompt = input.prompt.trim()
  if (!prompt) throw new Error("prompt 不能是空的")
  const config = await loadConfig()
  const workerConfig = config.worker_agent
  let worker: Worker
  if (input.worker) {
    worker = await requireWorker(input.worker)
    if (worker.status === "running") throw new Error(`力工 ${worker.id} 还在干活，等它这一轮结束再派`)
  } else {
    if (!input.directory) throw new Error("新力工需要 directory：worker（劳务派遣）在哪个项目目录干活")
    worker = newWorker(input.directory, input.title || summarize(prompt))
    worker.settings = snapshotOf(config)
  }
  // 初始提示词只在新线程的第一句话前面带一次，不记进力工轮次。
  const firstPrompt = worker.threadID ? prompt : composePrompt(workerConfig.initial_prompt, prompt)
  const startedAt = Date.now()
  worker.turns.push({ role: "host", text: prompt, at: startedAt })
  worker.opencodeSession = input.opencodeSession?.trim() || undefined
  worker.status = "running"
  worker.error = undefined
  if (input.worker) await claimWorkerTurn(worker)
  else await saveWorker(worker)

  // 返回独立的派活快照，后台终态写入不能改变已经交付的结果。
  const turn: RunningTurn = {
    worker,
    startedAt,
    number: worker.turns.filter((t) => t.role === "host").length,
  }
  running.set(worker.id, turn)
  void execute(turn, firstPrompt, worker.settings ?? snapshotOf(config), workerConfig.turn_timeout_seconds).catch(
    () => {
      console.error(`力工 ${worker.id} 第 ${turn.number} 轮执行收尾异常`)
    },
  )
  return result(structuredClone(worker))
}

/** 只在本轮所属进程设置一次性提醒。取消提醒不影响执行和终态通知。 */
export async function watchWorker(input: {
  worker: string
  opencodeSession?: string
  afterSeconds?: number
  cancel?: boolean
}): Promise<DispatchResult> {
  if (input.cancel !== undefined && input.afterSeconds !== undefined)
    throw new Error("cancel 和 after_seconds 不能同时传")
  const seconds = input.afterSeconds ?? 60
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86400)
    throw new Error("after_seconds 必须是 1 到 86400 的整数")
  const session = input.opencodeSession?.trim()
  // 同进程按调用顺序修改计时器，不让异步读取把取消和重设颠倒。
  const turn = running.get(input.worker)
  const worker = turn?.worker ?? (await requireWorker(input.worker))
  if (!session || session !== worker.opencodeSession)
    throw new Error("缺少本轮派活会话或会话不匹配，请用 worker_wait 或 worker_status 核对")
  if (turn?.saving) await turn.saving
  if (worker.status !== "running") return result(structuredClone(worker))
  if (!turn) throw new Error("本进程没有这一轮执行，请用 worker_wait 或 worker_status 核对")
  clearTimeout(turn.reminder)
  turn.reminder = undefined
  if (!input.cancel) {
    turn.reminder = setTimeout(() => {
      turn.reminder = undefined
      const now = Date.now()
      const last = turn.lastEvent
      const progress = last ? `最近事件 ${last.type}（${new Date(last.at).toISOString()}）` : "尚未收到 Codex 事件"
      notify(
        turn,
        `仍在执行，已过 ${Math.floor((now - turn.startedAt) / 1000)} 秒，${progress}。本次提醒已结束，执行结束后仍会通知。`,
      )
    }, seconds * 1000)
  }
  return result(structuredClone(worker))
}

/** 主动等待只跟踪调用时的轮次，避免把续派的结果当作本轮回话。 */
export async function waitWorker(workerID: string, waitSeconds?: number): Promise<DispatchResult> {
  let worker = await requireWorker(workerID)
  if (worker.status === "running") {
    const config = (await loadConfig()).worker_agent
    const deadline = Date.now() + clampWait(waitSeconds, config.wait_seconds, config.max_wait_seconds) * 1000
    const index = worker.turns.length - 1
    while (worker.status === "running" && Date.now() < deadline) {
      await sleep(Math.min(300, Math.max(1, deadline - Date.now())))
      worker = await requireWorker(workerID)
      if (worker.turns.findLastIndex((t) => t.role === "host") !== index)
        throw new Error("力工已续派，请用 worker_status 核对当前轮次")
    }
  }
  if (worker.status === "failed") throw new Error(`worker 这轮失败了：${worker.error ?? "未知错误"}`)
  return result(worker)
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
