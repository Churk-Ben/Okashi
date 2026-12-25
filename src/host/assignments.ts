/** 力工：选择 Harness、按轮派活、提醒和回传执行结果。 */

import { createHash } from "node:crypto"
import { realpath } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { redact, rejectCredentials, SafeError } from "../infra/safety.js"
import { clampWait, composePrompt } from "../infra/validation.js"
import type { NotifyHost } from "./notify.js"
import {
  claimWorkerTurn,
  listWorkers,
  loadWorker,
  newWorker,
  createWorker,
  saveWorkerTurn,
  workerResumeBlocker,
  type Worker,
} from "./store.js"
import { WorkerExecutionError, type AgentProfile, type WorkerConfig, type WorkerExecutor } from "../worker/api.js"

export interface DispatchInput {
  /** 派给 worker 的活：调查、实现、验证或审查，写清楚范围和限制。 */
  prompt: string
  /** 新力工时必填：worker 在哪个项目目录干活。 */
  directory?: string
  /** 接着同一个力工说。 */
  worker?: string
  /** 新力工的标题；不填就从第一句话里截。 */
  title?: string
  /** 仅新建时选择；省略沿用 worker_agent.backend。 */
  harness?: string
  /** 仅新建时覆盖所选 Harness 的模型。 */
  model?: string
  /** 本轮派活的宿主 OpenCode 会话。 */
  hostSessionID?: string
}

export interface DispatchResult {
  worker: Worker
  reply?: string
  stillRunning: boolean
}

function summarize(text: string): string {
  const first = text.trim().split(/\r?\n/)[0] ?? ""
  return first.length > 40 ? first.slice(0, 40) + "…" : first || "未命名力工"
}

function profileDigest(profile: AgentProfile): string {
  const { command, args, model, options } = profile
  return createHash("sha256")
    .update(
      JSON.stringify([command, args, model, Object.entries(options).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]),
    )
    .digest("hex")
}

interface RunningTurn {
  worker: Worker
  startedAt: number
  number: number
  lastEvent?: { type: string; at: number }
  controller: AbortController
  finished?: Promise<void>
  reminder?: NodeJS.Timeout
  saving?: Promise<void>
}

export function createAssignments(
  loadWorkerConfig: () => Promise<WorkerConfig>,
  triggerHost: NotifyHost,
  executor: WorkerExecutor,
) {
  const running = new Map<string, RunningTurn>()
  let closing = false

  function notify(turn: RunningTurn, message: string): void {
    const { id, hostSessionID, workerSessionID: sessionID } = turn.worker
    if (!hostSessionID || closing) return
    const text = `Okashi 力工 ${id} 第 ${turn.number} 轮（派活时间 ${turn.startedAt}，原生会话 ${sessionID ?? "尚未取得"}，自动通知，请宿主核对）：\n${message}`
    // 投递异常可能含服务端返回的敏感信息，只记录力工和轮次。
    void triggerHost(hostSessionID, redact(text)).catch(() => {
      console.error(`力工 ${id} 第 ${turn.number} 轮通知投递失败`)
    })
  }

  async function execute(turn: RunningTurn, prompt: string, profile: AgentProfile, timeoutSeconds: number) {
    const { worker, controller } = turn
    const { signal } = controller
    const timer = timeoutSeconds > 0 ? setTimeout(() => controller.abort(), timeoutSeconds * 1000) : undefined
    const active = () => running.get(worker.id) === turn && worker.status === "running"
    let message: string
    try {
      if (closing) throw new WorkerExecutionError("宿主正在关闭，未投递")
      const reply = await executor.run({
        directory: worker.directory,
        profile,
        sessionID: worker.workerSessionID,
        effective: worker.effective,
        prompt,
        signal,
        onProgress(event) {
          if (active() && !signal.aborted) turn.lastEvent = { type: event, at: Date.now() }
        },
        async onSession(id, effective) {
          if (
            !active() ||
            !id.trim() ||
            id === worker.hostSessionID ||
            (worker.workerSessionID && worker.workerSessionID !== id)
          )
            throw new WorkerExecutionError("力工会话身份冲突，已拒绝投递，请核实原生会话", true)
          worker.workerSessionID = id
          if (effective) worker.effective = { ...effective }
          try {
            await saveWorkerTurn(structuredClone(worker))
          } catch {
            throw new WorkerExecutionError("力工会话检查点保存失败，未投递，请核对记录")
          }
        },
      })
      if (signal.aborted) throw new WorkerExecutionError("取消期间原生执行已结束，请核实执行结果")
      const safeReply = redact(reply.trim())
      worker.turns.push({ role: "worker", text: safeReply, at: Date.now() })
      worker.status = "done"
      message = `已完成，请验收。力工回话：\n${safeReply}`
    } catch (error) {
      // 取消通知没有终态语义，必须等执行端给出收尾结论。
      worker.settlement =
        error instanceof WorkerExecutionError && !error.cleanupUnconfirmed ? "confirmed" : "unconfirmed"
      const detail = error instanceof WorkerExecutionError ? redact(error.message) : "力工执行异常，请核实原生执行结果"
      worker.error = signal.aborted && !closing ? `力工执行超时（${timeoutSeconds} 秒）。${detail}` : detail
      worker.status = "failed"
      message = `${worker.error}\n收尾状态：${worker.settlement === "confirmed" ? "已确认" : "未确认"}。${workerResumeBlocker(worker) ?? "请先核实已有执行结果，再决定是否续派"}`
    } finally {
      clearTimeout(timer)
      clearTimeout(turn.reminder)
    }
    turn.saving = (async () => {
      // 只补写本轮终态一次；保存失败不能触发原生任务重投，也不能越过最新轮次检查。
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await saveWorkerTurn(worker)
          return
        } catch {
          // 两次都失败后仍通知安全诊断，磁盘上的 running 继续阻断续派。
        }
      }
      message = `警告：终态保存失败，磁盘可能仍显示运行中，请核对后再处理。\n${message}`
      console.error(`力工 ${worker.id} 第 ${turn.number} 轮终态保存失败`)
    })()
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
    if (!worker) throw new SafeError(`没有这个力工：${id}`)
    return worker
  }

  async function dispatch(input: DispatchInput): Promise<DispatchResult> {
    const prompt = input.prompt.trim()
    if (!prompt) throw new SafeError("prompt 不能是空的")
    rejectCredentials(prompt, input.title)
    const workerConfig = await loadWorkerConfig()
    if (closing) throw new SafeError("宿主正在关闭，不能派活")
    const previous = input.worker !== undefined ? await requireWorker(input.worker) : undefined
    if (previous) {
      if (input.harness !== undefined || input.model !== undefined)
        throw new SafeError("续派不能传 harness 或 model，请沿用原力工；需要更换时新建力工")
      const blocker = workerResumeBlocker(previous)
      if (blocker) throw new SafeError(blocker)
    }
    const { agents, backend } = workerConfig
    if (!agents || !backend)
      throw new SafeError("派活需要 version = 2 及显式启用的 worker_agent.agents 档案；旧权限设置无法自动迁移")
    const harness = previous?.harness ?? input.harness ?? backend
    if (!Object.hasOwn(agents, harness) || !agents[harness].enabled)
      throw new SafeError("所选 ACP 档案不存在或已禁用，请核对 worker_agent.agents")
    const directory = previous?.directory ?? input.directory
    if (!directory || !isAbsolute(directory)) throw new SafeError("ACP 力工需要绝对项目目录")
    const cwd = await realpath(directory).catch(() => {
      throw new SafeError("无法访问力工项目目录，请核对路径和权限")
    })
    const worker = previous ?? newWorker(cwd, input.title || summarize(prompt))
    const profile = agents[harness]
    const digest = profileDigest(profile)
    if (previous && (cwd !== directory || previous.settings?.profileDigest !== digest))
      throw new SafeError("原力工的目录或 ACP 档案已变更，不能续派；请恢复原设置或核实后另建")
    const model = previous?.settings?.model ?? input.model ?? profile.model
    if (input.model !== undefined && !model.trim()) throw new SafeError("model 不能为空")
    const hostSessionID = input.hostSessionID?.trim() || undefined
    if (worker.workerSessionID !== undefined && worker.workerSessionID === hostSessionID)
      throw new SafeError("力工会话不能与派活宿主会话相同")
    worker.protocol = "acp"
    worker.harness = harness
    worker.settings = { model, profileDigest: digest }
    // 初始提示词只在原生会话的第一句话前面带一次，不记进力工轮次。
    const firstPrompt = previous ? prompt : composePrompt(workerConfig.initial_prompt, prompt)
    const startedAt = Date.now()
    worker.turns.push({ role: "host", text: prompt, at: startedAt })
    worker.hostSessionID = hostSessionID
    worker.status = "running"
    worker.error = undefined
    worker.settlement = undefined
    if (previous) await claimWorkerTurn(worker)
    else await createWorker(worker)

    // 返回独立的派活快照，后台终态写入不能改变已经交付的结果。
    const turn: RunningTurn = {
      worker,
      controller: new AbortController(),
      startedAt,
      number: worker.turns.filter((t) => t.role === "host").length,
    }
    running.set(worker.id, turn)
    turn.finished = execute(turn, firstPrompt, { ...profile, model }, workerConfig.turn_timeout_seconds).catch(() => {
      console.error(`力工 ${worker.id} 第 ${turn.number} 轮执行收尾异常`)
    })
    return result(structuredClone(worker))
  }

  /** 只在本轮所属进程设置一次性提醒。取消提醒不影响执行和终态通知。 */
  async function watchWorker(input: {
    worker: string
    hostSessionID?: string
    afterSeconds?: number
    cancel?: boolean
  }): Promise<DispatchResult> {
    if (input.cancel !== undefined && input.afterSeconds !== undefined)
      throw new SafeError("cancel 和 after_seconds 不能同时传")
    const seconds = input.afterSeconds ?? 60
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86400)
      throw new SafeError("after_seconds 必须是 1 到 86400 的整数")
    const session = input.hostSessionID?.trim()
    // 同进程按调用顺序修改计时器，不让异步读取把取消和重设颠倒。
    const turn = running.get(input.worker)
    const worker = turn?.worker ?? (await requireWorker(input.worker))
    if (!session || session !== worker.hostSessionID)
      throw new SafeError("缺少本轮派活会话或会话不匹配，请用 worker_wait 或 worker_status 核对")
    if (turn?.saving) await turn.saving
    if (worker.status !== "running") return result(structuredClone(worker))
    if (!turn) throw new SafeError("本进程没有这一轮执行，请用 worker_wait 或 worker_status 核对")
    clearTimeout(turn.reminder)
    turn.reminder = undefined
    if (!input.cancel) {
      turn.reminder = setTimeout(() => {
        turn.reminder = undefined
        const now = Date.now()
        const last = turn.lastEvent
        const progress = last ? `最近事件 ${last.type}（${new Date(last.at).toISOString()}）` : "尚未收到 ACP 事件"
        notify(
          turn,
          `仍在执行，已过 ${Math.floor((now - turn.startedAt) / 1000)} 秒，${progress}。本次提醒已结束，执行结束后仍会通知。`,
        )
      }, seconds * 1000)
    }
    return result(structuredClone(worker))
  }

  /** 主动等待只跟踪调用时的轮次；取消只结束等待，不影响执行或提醒。 */
  async function waitWorker(workerID: string, waitSeconds?: number, signal?: AbortSignal): Promise<DispatchResult> {
    const startedAt = Date.now()
    try {
      signal?.throwIfAborted()
      let worker = await requireWorker(workerID)
      signal?.throwIfAborted()
      if (worker.status === "running") {
        const config = await loadWorkerConfig()
        signal?.throwIfAborted()
        const deadline = startedAt + clampWait(waitSeconds, config.wait_seconds, config.max_wait_seconds) * 1000
        const index = worker.turns.length - 1
        while (worker.status === "running") {
          const remaining = deadline - Date.now()
          if (remaining <= 0) break
          await sleep(Math.min(300, remaining), undefined, { signal })
          signal?.throwIfAborted()
          worker = await requireWorker(workerID)
          signal?.throwIfAborted()
          if (worker.turns.findLastIndex((t) => t.role === "host") !== index)
            throw new SafeError("力工已续派，请用 worker_status 核对当前轮次")
        }
      }
      if (worker.status === "failed")
        throw new SafeError(
          `worker 这轮失败了：${worker.error ?? "未知错误"}\n${workerResumeBlocker(worker) ?? "本轮收尾已确认，请先核实已有执行结果再续派"}`,
        )
      return result(worker)
    } catch (error) {
      if (signal?.aborted) throw new SafeError("本次等待已取消")
      throw error
    }
  }

  interface WorkerView {
    worker: Worker
    lastPrompt?: string
    lastReply?: string
  }

  async function viewWorker(workerID: string): Promise<WorkerView> {
    const worker = await loadWorker(workerID)
    if (!worker) throw new SafeError(`没有这个力工：${workerID}`)
    const host = [...worker.turns].reverse().find((turn) => turn.role === "host")
    const workerTurn = [...worker.turns].reverse().find((turn) => turn.role === "worker")
    return { worker, lastPrompt: host?.text, lastReply: workerTurn?.text }
  }

  async function recentWorkers(limit = 10): Promise<Worker[]> {
    return (await listWorkers()).slice(0, Math.min(Math.max(limit, 1), 50))
  }

  async function close() {
    closing = true
    const turns = [...running.values()]
    for (const turn of turns) turn.controller.abort()
    await Promise.all(turns.map((turn) => turn.finished))
  }
  return { dispatch, watchWorker, waitWorker, viewWorker, recentWorkers, close }
}
