/** 力工：选择 Harness、按轮派活、提醒和回传执行结果。 */

import { isModelRef } from "./config.js"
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
import {
  WorkerProviderError,
  type WorkerConfig,
  type WorkerEventHandler,
  type WorkerHarness,
  type WorkerProvider,
  type WorkerSettings,
  type OpenCodeWorkerSettings,
} from "../worker/api.js"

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
  harness?: WorkerHarness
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function summarize(text: string): string {
  const first = text.trim().split(/\r?\n/)[0] ?? ""
  return first.length > 40 ? first.slice(0, 40) + "…" : first || "未命名力工"
}

function requireHarness(value: unknown): WorkerHarness {
  if (value !== "codex" && value !== "opencode") throw new Error("harness 必须是 codex 或 opencode")
  return value
}

function requireModel(value: unknown, harness: WorkerHarness): string {
  if (typeof value !== "string" || !value.trim() || /\s/.test(value.trim()))
    throw new Error("model 必须是非空的有效模型名称")
  const model = value.trim()
  if (harness === "opencode" && !isModelRef(model))
    throw new Error("OpenCode model 要写成 provider/model 或 provider/model#variant")
  return model
}

interface RunningTurn {
  worker: Worker
  startedAt: number
  number: number
  lastEvent?: { type: string; at: number }
  reminder?: NodeJS.Timeout
  saving?: Promise<void>
}

export function createAssignments(
  loadWorkerConfig: () => Promise<WorkerConfig>,
  triggerHost: NotifyHost,
  codexWorkerProvider: WorkerProvider<WorkerSettings>,
  opencodeWorkerProvider: WorkerProvider<OpenCodeWorkerSettings>,
) {
  const running = new Map<string, RunningTurn>()

  function notify(turn: RunningTurn, message: string): void {
    const { id, opencodeSession } = turn.worker
    if (!opencodeSession) return
    const sessionID = turn.worker.harness === "opencode" ? turn.worker.workerSessionID : turn.worker.threadID
    const text = `Okashi 力工 ${id} 第 ${turn.number} 轮（派活时间 ${turn.startedAt}，原生会话 ${sessionID ?? "尚未取得"}，自动通知，请宿主核对）：\n${message}`
    // 投递异常可能含服务端返回的敏感信息，只记录力工和轮次。
    void triggerHost(opencodeSession, text).catch(() => {
      console.error(`力工 ${id} 第 ${turn.number} 轮通知投递失败`)
    })
  }

  /** 最终回复也可能引用命令输出，保存和通知前过滤常见认证头和密钥。 */
  function redactReply(text: string): string {
    return text
      .trim()
      .replace(/(\bauthorization["']?[ \t]*[:=][ \t]*["']?(?:Bearer|Basic)[ \t]+)[\w+/._~=-]+/gi, "$1[已隐藏]")
      .replace(/\bBearer[ \t]+(?=[\w+/._~=-]*[\d_./+~-])[\w+/._~=-]{10,}/gi, "Bearer [已隐藏]")
      .replace(/\bsk-[a-zA-Z0-9_-]{16,}/g, "[已隐藏密钥]")
      .replace(
        /(\b(?:api[_-]?key|access[_-]?token|password|secret|token)["']?[ \t]*[:=][ \t]*["']?)(?=[\w+/._~=-]*\d)[\w+/._~=-]{16,}/gi,
        "$1[已隐藏]",
      )
  }

  async function execute(turn: RunningTurn, prompt: string, config: WorkerConfig) {
    const worker = turn.worker
    const harness = requireHarness(worker.harness === undefined ? "codex" : worker.harness)
    const name = harness === "opencode" ? "OpenCode" : "Codex"
    const timeoutSeconds = config.turn_timeout_seconds
    const controller = new AbortController()
    let timer: NodeJS.Timeout | undefined
    let run: Promise<string> | undefined
    let checkpoint: Promise<void> | undefined
    let acceptingEvents = true
    let timedOut = false
    let message: string
    try {
      const onEvent: WorkerEventHandler = (event) => {
        if (!acceptingEvents || running.get(worker.id) !== turn || (controller.signal.aborted && harness === "codex"))
          return
        turn.lastEvent = { type: event.type, at: Date.now() }
        if (event.sessionID !== undefined) {
          const previous = harness === "opencode" ? worker.workerSessionID : worker.threadID
          if (previous === event.sessionID) return
          if (previous !== undefined)
            throw new WorkerProviderError("力工原生会话 ID 已变化，请先核实原会话与已有执行结果，再新建力工", true)
          if (harness === "opencode") {
            if (event.sessionID === worker.opencodeSession)
              throw new WorkerProviderError("OpenCode 力工会话不能与派活宿主会话相同")
            worker.workerSessionID = event.sessionID
          } else worker.threadID = event.sessionID
          // 检查点保存独立快照，收尾必须等它结束；不得把 running 迟写到终态或续派之后。
          checkpoint = saveWorkerTurn(structuredClone(worker)).catch(() => {
            if (harness === "codex") controller.abort()
            throw new WorkerProviderError(
              `${name} 原生会话 ID 保存失败，请先核实记录、原生会话与已有执行结果`,
              harness === "codex",
            )
          })
          return checkpoint
        }
      }
      const input = {
        directory: worker.directory,
        sessionID: harness === "opencode" ? worker.workerSessionID : worker.threadID,
        hostSessionID: worker.opencodeSession,
        prompt,
        signal: controller.signal,
      }
      const settings = worker.settings
      if (harness === "opencode") {
        if (!settings || !("agent" in settings)) throw new WorkerProviderError("OpenCode 力工缺少设置快照，请核对记录")
        run = opencodeWorkerProvider.run({ ...input, settings }, onEvent)
      } else {
        if (settings && !("sandboxMode" in settings))
          throw new WorkerProviderError("Codex 力工设置快照无效，请核对记录")
        run = codexWorkerProvider.run({ ...input, settings: settings ?? codexWorkerProvider.snapshot(config) }, onEvent)
      }
      const reply =
        timeoutSeconds > 0
          ? await Promise.race([
              run,
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                  timedOut = true
                  controller.abort()
                  reject(controller.signal.reason)
                }, timeoutSeconds * 1000)
              }),
            ])
          : await run
      acceptingEvents = false
      const safeReply = redactReply(reply)
      worker.turns.push({ role: "worker", text: safeReply, at: Date.now() })
      worker.status = "done"
      message = `已完成，请验收。力工回话：\n${safeReply}`
    } catch (error) {
      // OpenCode 的中止请求可能晚到，清理结束前保持 running，防止影响续派轮次。
      let cleanupUnconfirmed = error instanceof WorkerProviderError ? error.cleanupUnconfirmed : run !== undefined
      if (timedOut && harness === "opencode") {
        try {
          await run
          cleanupUnconfirmed = false
        } catch (runError) {
          error = runError
          cleanupUnconfirmed = !(runError instanceof WorkerProviderError) || runError.cleanupUnconfirmed
        }
      }
      worker.settlement = (timedOut && harness === "codex") || cleanupUnconfirmed ? "unconfirmed" : "confirmed"
      // 原始异常可能包含整段 stderr、命令或认证信息，只信任 Provider 的预设提示。
      const detail = error instanceof WorkerProviderError ? error.message : `${name} 执行失败，请核实执行结果`
      worker.error = timedOut ? `${name} 执行超时（${timeoutSeconds} 秒），已停止等待。${detail}` : detail
      worker.status = "failed"
      message = `${worker.error}\n收尾状态：${worker.settlement === "confirmed" ? "已确认" : "未确认"}。${workerResumeBlocker(worker) ?? "请先核实已有执行结果，再决定是否续派"}`
    } finally {
      acceptingEvents = false
      clearTimeout(timer)
      clearTimeout(turn.reminder)
    }
    turn.saving = (async () => {
      await checkpoint?.catch(() => {})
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
    if (!worker) throw new Error(`没有这个力工：${id}`)
    return worker
  }

  async function dispatch(input: DispatchInput): Promise<DispatchResult> {
    const prompt = input.prompt.trim()
    if (!prompt) throw new Error("prompt 不能是空的")
    const workerConfig = await loadWorkerConfig()
    let worker: Worker
    let harness: WorkerHarness
    if (input.worker) {
      if (input.harness !== undefined || input.model !== undefined)
        throw new Error("续派不能传 harness 或 model，请沿用原力工；需要更换时新建力工")
      worker = await requireWorker(input.worker)
      harness = requireHarness(worker.harness === undefined ? "codex" : worker.harness)
      const blocker = workerResumeBlocker(worker)
      if (blocker) throw new Error(blocker)
    } else {
      harness = requireHarness(input.harness === undefined ? workerConfig.backend : input.harness)
      if (!input.directory) throw new Error("新力工需要 directory：worker（劳务派遣）在哪个项目目录干活")
      worker = newWorker(input.directory, input.title || summarize(prompt))
      worker.harness = harness
      const model = input.model === undefined ? undefined : requireModel(input.model, harness)
      worker.settings =
        harness === "opencode"
          ? opencodeWorkerProvider.snapshot(workerConfig, model)
          : codexWorkerProvider.snapshot(workerConfig, model)
    }
    if (harness === "opencode" && workerConfig.backend !== "opencode" && !workerConfig.opencode.enabled)
      throw new Error(
        'OpenCode 力工未启用，请在配置中选择一种设置：\n[worker_agent.opencode]\nenabled = true\n\n或：\n[worker_agent]\nbackend = "opencode"',
      )
    const hostSessionID = input.hostSessionID?.trim() || undefined
    if (harness === "opencode" && worker.workerSessionID !== undefined && worker.workerSessionID === hostSessionID)
      throw new Error("OpenCode 力工会话不能与派活宿主会话相同")
    // 初始提示词只在原生会话的第一句话前面带一次，不记进力工轮次。
    const sessionID = harness === "opencode" ? worker.workerSessionID : worker.threadID
    const firstPrompt = sessionID ? prompt : composePrompt(workerConfig.initial_prompt, prompt)
    const startedAt = Date.now()
    worker.turns.push({ role: "host", text: prompt, at: startedAt })
    worker.opencodeSession = hostSessionID
    worker.status = "running"
    worker.error = undefined
    worker.settlement = undefined
    if (input.worker) await claimWorkerTurn(worker)
    else await createWorker(worker)

    // 返回独立的派活快照，后台终态写入不能改变已经交付的结果。
    const turn: RunningTurn = {
      worker,
      startedAt,
      number: worker.turns.filter((t) => t.role === "host").length,
    }
    running.set(worker.id, turn)
    void execute(turn, firstPrompt, workerConfig).catch(() => {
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
      throw new Error("cancel 和 after_seconds 不能同时传")
    const seconds = input.afterSeconds ?? 60
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86400)
      throw new Error("after_seconds 必须是 1 到 86400 的整数")
    const session = input.hostSessionID?.trim()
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
        const name = worker.harness === "opencode" ? "OpenCode" : "Codex"
        const progress = last ? `最近事件 ${last.type}（${new Date(last.at).toISOString()}）` : `尚未收到 ${name} 事件`
        notify(
          turn,
          `仍在执行，已过 ${Math.floor((now - turn.startedAt) / 1000)} 秒，${progress}。本次提醒已结束，执行结束后仍会通知。`,
        )
      }, seconds * 1000)
    }
    return result(structuredClone(worker))
  }

  /** 主动等待只跟踪调用时的轮次，避免把续派的结果当作本轮回话。 */
  async function waitWorker(workerID: string, waitSeconds?: number): Promise<DispatchResult> {
    let worker = await requireWorker(workerID)
    if (worker.status === "running") {
      const config = await loadWorkerConfig()
      const deadline = Date.now() + clampWait(waitSeconds, config.wait_seconds, config.max_wait_seconds) * 1000
      const index = worker.turns.length - 1
      while (worker.status === "running" && Date.now() < deadline) {
        await sleep(Math.min(300, Math.max(1, deadline - Date.now())))
        worker = await requireWorker(workerID)
        if (worker.turns.findLastIndex((t) => t.role === "host") !== index)
          throw new Error("力工已续派，请用 worker_status 核对当前轮次")
      }
    }
    if (worker.status === "failed")
      throw new Error(
        `worker 这轮失败了：${worker.error ?? "未知错误"}\n${workerResumeBlocker(worker) ?? "本轮收尾已确认，请先核实已有执行结果再续派"}`,
      )
    return result(worker)
  }

  interface WorkerView {
    worker: Worker
    lastPrompt?: string
    lastReply?: string
  }

  async function viewWorker(workerID: string): Promise<WorkerView> {
    const worker = await loadWorker(workerID)
    if (!worker) throw new Error(`没有这个力工：${workerID}`)
    const host = [...worker.turns].reverse().find((turn) => turn.role === "host")
    const workerTurn = [...worker.turns].reverse().find((turn) => turn.role === "worker")
    return { worker, lastPrompt: host?.text, lastReply: workerTurn?.text }
  }

  async function recentWorkers(limit = 10): Promise<Worker[]> {
    return (await listWorkers()).slice(0, Math.min(Math.max(limit, 1), 50))
  }

  return { dispatch, watchWorker, waitWorker, viewWorker, recentWorkers }
}
