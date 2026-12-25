/** OpenCode 力工：独立原生会话、按输入 ID 验收单轮结果，并有界清理本轮执行。 */

import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { isModelRef, parseModelRef } from "../host/config.js"
import { loadConfig } from "../entrypoints/config.js"
import {
  HostSession,
  findService,
  OpenCodeRequestError,
  messageText,
  type ModelRef,
  type OpenCodeMessage,
  type OpenCodeSession,
  type OpenCodeInbox,
} from "../host/session.js"
import {
  type OpenCodeWorkerSettings,
  WorkerProviderError,
  type WorkerProvider,
  type WorkerRunInput,
  type WorkerEventHandler,
} from "../worker/api.js"

const errors = {
  options: "OpenCode 力工的 agent、模型或 variant 不可用，请检查原生选项后新建力工",
  session: "OpenCode 力工原生会话不匹配或不可用，请核对原会话；不会重建或重新投递",
  busy: "OpenCode 力工会话仍有执行或待投递输入，请核对原会话后再派活",
  changed: "OpenCode 力工会话选项或输入已改变，请核对原会话；不会切换模型或重新投递",
  service: "无法连接或读取 OpenCode 服务，请检查服务注册、服务状态与 V2 接口后核对原会话",
  permission: "OpenCode 拒绝了访问或执行，请检查原生权限与连接授权后核对原会话",
  rejected: "OpenCode 拒绝了本轮输入，请核对原生选项和会话后再派活",
  failed: "OpenCode 本轮原生执行失败，请核对原会话的执行结果后再派活",
  interrupted: "OpenCode 本轮原生执行已中断，请核对已有执行结果后再派活",
  unknown: "无法确认 OpenCode 本轮执行结果，请核对原会话；不会自动重试或重做",
  empty: "OpenCode 本轮已结束但没有可交付正文，请核对原会话后再派活",
  cancelled: "OpenCode 本轮已停止等待并完成清理，请核对已有执行结果后再派活",
  unsettled: "OpenCode 本轮执行或清理状态不明，不能续派；请先核对原会话",
} as const

const unsettled = new Set<string>()
const running = new Set<string>()
const requestSignal = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(10_000)])
function fail(message: string, cleanupUnconfirmed = false): never {
  throw new WorkerProviderError(message, cleanupUnconfirmed)
}

type Input = WorkerRunInput<OpenCodeWorkerSettings>
interface Options {
  agent?: string
  model?: ModelRef
}
interface Ownership extends OpenCodeWorkerSettings {
  version: 1
  nonce: string
}
interface Turn extends Input {
  sessionID: string
  oc: HostSession
  owner: Ownership
  expected: Options
  inputID: string
  ended: boolean
}

/** 省略 variant 交由原生选择；明确指定时必须一致，包括显式的 default。 */
function matchesModel(actual: ModelRef | undefined, expected: ModelRef): boolean {
  return (
    actual?.providerID === expected.providerID &&
    actual?.id === expected.id &&
    (expected.variant === undefined || actual.variant === expected.variant)
  )
}

function validModel(model: ModelRef | undefined): model is ModelRef {
  return typeof model?.providerID === "string" && !!model.providerID && typeof model.id === "string" && !!model.id
}

function ownership(session: OpenCodeSession, input: Input): Ownership {
  const owner = session?.metadata?.okashiWorker as Ownership | undefined
  if (
    !session ||
    session.id !== input.sessionID ||
    typeof session.location?.directory !== "string" ||
    resolve(session.location.directory) !== resolve(input.directory) ||
    session.parentID !== undefined ||
    session.revert !== undefined ||
    session.time?.archived !== undefined ||
    owner?.version !== 1 ||
    typeof owner.nonce !== "string" ||
    !/^[a-f0-9]{32}$/.test(owner.nonce) ||
    owner.agent !== input.settings.agent ||
    owner.model !== input.settings.model
  )
    fail(errors.session)
  return owner
}

/** V2 选择当前默认 agent 时可能省略会话字段，回复中的实际 agent 仍须匹配。 */
function checkOptions(session: Options, expected: Options, allowImplicitAgent = false): void {
  if (
    (expected.agent && session.agent !== expected.agent && !(allowImplicitAgent && session.agent === undefined)) ||
    (expected.model && !matchesModel(session.model, expected.model))
  )
    fail(errors.changed)
}

/** 只读到所需输入边界；沿原生游标翻页，不用时间戳或固定历史窗口猜测归属。 */
async function readMessages(
  oc: HostSession,
  sessionID: string,
  signal: AbortSignal,
  boundary: (message: OpenCodeMessage) => boolean,
): Promise<OpenCodeMessage[]> {
  const messages: OpenCodeMessage[] = []
  const cursors = new Set<string>()
  const ids = new Set<string>()
  let cursor: string | undefined
  const bounded = requestSignal(signal)
  do {
    const page = await oc.messagePage(sessionID, { cursor, signal: bounded })
    if (!Array.isArray(page?.data) || !page.cursor || typeof page.cursor !== "object") fail(errors.unknown)
    for (const message of page.data) {
      if (!message || typeof message.id !== "string" || typeof message.type !== "string" || ids.has(message.id))
        fail(errors.unknown)
      ids.add(message.id)
      messages.push(message)
      if (boundary(message)) return messages
    }
    const next = page.cursor.next
    if (next !== undefined && next !== null && (typeof next !== "string" || !next || cursors.has(next)))
      fail(errors.unknown)
    cursor = next || undefined
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return messages
}

const control = (message: OpenCodeMessage) => ["agent-switched", "model-switched"].includes(message.type)
const confirmedIdle = (message?: OpenCodeMessage) =>
  message?.type === "idle" && ["succeeded", "failed", "interrupted"].includes(message.outcome ?? "")
const foreign = (message: OpenCodeMessage) =>
  control(message) || ["user", "synthetic", "shell", "location-switched"].includes(message.type)
const ownInput = (turn: Turn, message?: OpenCodeMessage) =>
  message?.id === turn.inputID &&
  message.type === "user" &&
  message.text === turn.prompt &&
  message.metadata?.okashiWorker === turn.owner.nonce
const ownPending = (turn: Turn, item: OpenCodeInbox) =>
  item.id === turn.inputID &&
  item.sessionID === turn.sessionID &&
  item.type === "user" &&
  item.payload?.text === turn.prompt

async function checkAvailable(
  oc: HostSession,
  directory: string,
  options: Options,
  signal: AbortSignal,
): Promise<void> {
  if (options.agent && !(await oc.agents(directory, requestSignal(signal))).some((item) => item.id === options.agent))
    fail(errors.options)
  if (!options.model) return
  const model = options.model
  const selected = (await oc.models(directory, requestSignal(signal))).find(
    (item) => item.providerID === model.providerID && item.id === model.id && item.enabled,
  )
  if (
    !selected ||
    (model.variant && model.variant !== "default" && !selected.variants.some((item) => item.id === model.variant))
  )
    fail(errors.options)
}

async function activity(oc: HostSession, sessionID: string, signal: AbortSignal) {
  const [active, inbox] = await Promise.all([oc.activeSessions(signal), oc.inbox(sessionID, signal)])
  if (!active || typeof active !== "object" || Array.isArray(active) || !Array.isArray(inbox)) fail(errors.unknown)
  if (sessionID in active && active[sessionID]?.type !== "running") fail(errors.unknown)
  return { busy: sessionID in active, inbox }
}

function checkSessionID(id: unknown, hostSessionID?: string): asserts id is string {
  if (typeof id !== "string" || !id.startsWith("ses_") || id.length <= 4 || id === hostSessionID) fail(errors.session)
}

async function prepare(input: Input, onEvent: WorkerEventHandler): Promise<Turn> {
  const { directory, settings, signal, hostSessionID } = input
  let sessionID = input.sessionID
  let claimed = false
  let cleanupConfirmed = sessionID === undefined
  try {
    signal.throwIfAborted()
    if (sessionID !== undefined) checkSessionID(sessionID, hostSessionID)
    if (sessionID && unsettled.has(sessionID)) fail(errors.unsettled, true)
    if (settings.model && !isModelRef(settings.model)) fail(errors.options)
    const requested = { agent: settings.agent || undefined, model: parseModelRef(settings.model) }
    const oc = new HostSession(await findService((await loadConfig()).host_agent.service_file), requested)
    let created: Ownership | undefined
    if (sessionID === undefined) {
      await checkAvailable(oc, directory, requested, signal)
      created = { ...settings, version: 1, nonce: randomUUID().replaceAll("-", "") }
      sessionID = await oc.createSession(directory, "Okashi 力工", {
        signal: requestSignal(signal),
        metadata: { okashiWorker: created },
      })
      checkSessionID(sessionID, hostSessionID)
      // 首次原生 ID 保存成功后才允许继续；检查点期间的取消仍禁止投递。
      await onEvent({ type: "session.created", sessionID })
      signal.throwIfAborted()
    }
    // 已有原生会话须核对归属、历史和活动，不能把准备失败当作收尾完成。
    cleanupConfirmed = false
    if (running.has(sessionID)) fail(errors.busy)
    running.add(sessionID)
    claimed = true
    const [session, history] = await Promise.all([
      oc.getSession(sessionID, requestSignal(signal)),
      readMessages(oc, sessionID, signal, (message) => message.type === "user"),
    ])
    const owner = ownership(session, { ...input, sessionID })
    if (created && owner.nonce !== created.nonce) fail(errors.session)
    const previousInput = history.at(-1)
    const idle = history.findIndex((message) => message.type === "idle")
    if (history.length && (previousInput?.type !== "user" || previousInput.metadata?.okashiWorker !== owner.nonce))
      fail(errors.changed)
    if (history.length && (idle < 0 || !history.slice(0, idle).every(control))) fail(errors.busy)
    if (history.length && !confirmedIdle(history[idle])) fail(errors.unknown)
    const previous = history.find((message) => message.type === "assistant")
    if (previous && (!validModel(previous.model) || !previous.agent)) fail(errors.unknown)
    const expected = {
      agent: requested.agent ?? previous?.agent ?? session.agent,
      model: requested.model ?? previous?.model ?? session.model,
    }
    if (previous) checkOptions(previous, requested)
    checkOptions(session, {
      agent: requested.agent ?? (session.agent ? expected.agent : undefined),
      model: requested.model ?? (session.model ? expected.model : undefined),
    })
    if (!created) await checkAvailable(oc, directory, expected, signal)
    const state = await activity(oc, sessionID, requestSignal(signal))
    if (state.busy || state.inbox.length) fail(errors.busy)
    // 只在原生会话尚无选择时固定上一轮实际选项；原生切换会追加控制消息。
    if (previous && (!session.agent || !session.model)) {
      await oc.selectOptions(
        sessionID,
        { agent: !session.agent ? expected.agent : undefined, model: !session.model ? expected.model : undefined },
        requestSignal(signal),
      )
      const selected = await oc.getSession(sessionID, requestSignal(signal))
      if (ownership(selected, { ...input, sessionID }).nonce !== owner.nonce) fail(errors.session)
      checkOptions(selected, expected, !settings.agent)
    }
    return {
      ...input,
      sessionID,
      oc,
      owner,
      expected,
      inputID: `msg_${randomUUID().replaceAll("-", "")}`,
      ended: false,
    }
  } catch (error) {
    if (claimed && sessionID) running.delete(sessionID)
    return reportError(error, signal, false, !cleanupConfirmed)
  }
}

/** wait 可能在任务启动前返回空闲，必须等到本轮输入之后的原生 idle。 */
async function waitForTurn(turn: Turn, onEvent: WorkerEventHandler): Promise<OpenCodeMessage[]> {
  const { oc, sessionID, signal } = turn
  while (true) {
    signal.throwIfAborted()
    try {
      await oc.waitIdle(sessionID, 30_000, signal)
    } catch (error) {
      if (signal.aborted || !(error instanceof Error) || error.name !== "TimeoutError") throw error
      onEvent({ type: "execution.running" })
      continue
    }
    const inbox = await oc.inbox(sessionID, requestSignal(signal))
    if (!Array.isArray(inbox)) fail(errors.unknown)
    if (inbox.length) {
      if (inbox.length !== 1 || !ownPending(turn, inbox[0])) fail(errors.changed)
      onEvent({ type: "input.queued" })
    } else {
      const messages = await readMessages(oc, sessionID, signal, (message) => message.id === turn.inputID)
      if (!ownInput(turn, messages.pop())) fail(errors.unknown)
      if (messages.some(foreign)) fail(errors.changed)
      if (messages[0]?.type === "idle" && messages.filter((message) => message.type === "idle").length === 1) {
        if (!confirmedIdle(messages[0])) fail(errors.unknown)
        turn.ended = true
        return messages
      }
      if (!(await activity(oc, sessionID, requestSignal(signal))).busy) fail(errors.unknown)
    }
    await sleep(100, undefined, { signal })
  }
}

function nativeFailure(error?: { type?: string; status?: number }): never {
  if (
    error?.status === 401 ||
    error?.status === 403 ||
    ["Permission.BlockedError", "Permission.DeclinedError"].includes(error?.type ?? "")
  )
    fail(errors.permission)
  if (["ModelNotFoundError", "Provider.ModelNotFoundError", "Session.AgentNotFoundError"].includes(error?.type ?? ""))
    fail(errors.options)
  return fail(errors.failed)
}

async function acceptResult(turn: Turn, messages: OpenCodeMessage[]): Promise<string> {
  const { oc, sessionID, signal, expected } = turn
  if (messages[0].outcome === "failed") nativeFailure(messages[0].error)
  if (messages[0].outcome === "interrupted") fail(errors.interrupted)
  const replies = messages.filter((message) => message.type === "assistant")
  const final = replies[0]
  if (!final) fail(errors.empty)
  if (final.error) nativeFailure(final.error)
  if (!Number.isFinite(final.time?.completed) || final.finish !== "stop") fail(errors.unknown)
  const agent = expected.agent ?? final.agent
  const model = expected.model ?? final.model
  if (!agent || !validModel(model)) fail(errors.unknown)
  if (replies.some((message) => message.agent !== agent || !matchesModel(message.model, model))) fail(errors.changed)
  const text = messageText(final)
  if (!text) fail(errors.empty)
  const session = await oc.getSession(sessionID, requestSignal(signal))
  if (ownership(session, turn).nonce !== turn.owner.nonce || session.outcome !== messages[0].outcome)
    fail(errors.unknown)
  checkOptions(session, expected, !turn.settings.agent)
  signal.throwIfAborted()
  return text
}

/** V2 中止接口没有执行 ID 条件；发送前复核输入、待投递项和执行边界。 */
async function cleanup(turn: Turn): Promise<boolean> {
  const { oc, sessionID, inputID } = turn
  const signal = AbortSignal.timeout(2_000)
  const snapshot = async () => {
    const session = await oc.getSession(sessionID, signal)
    if (ownership(session, turn).nonce !== turn.owner.nonce) fail(errors.session)
    return { session, ...(await activity(oc, sessionID, signal)) }
  }
  try {
    const before = await snapshot()
    const pending = before.inbox.find((item) => item.id === inputID)
    if (pending) {
      if (!ownPending(turn, pending)) return false
      await oc.cancelInput(sessionID, inputID, signal)
    }
    const messages = await readMessages(oc, sessionID, signal, (message) => message.id === inputID)
    // DELETE 对已投递项也是成功空操作，撤回结果须结合历史和新的活动快照确认。
    const state = pending ? await snapshot() : before
    const input = messages.pop()
    if (state.inbox.length) return false
    if (input?.id !== inputID) {
      return (
        !!pending &&
        !state.busy &&
        state.session.time?.busy === before.session.time?.busy &&
        state.session.time?.idle === before.session.time?.idle
      )
    }
    if (!ownInput(turn, input) || messages.some(foreign)) return false
    if (messages.some((message) => message.type === "idle"))
      return (
        confirmedIdle(messages[0]) &&
        messages.filter((message) => message.type === "idle").length === 1 &&
        (!pending || !state.busy)
      )
    if (!state.busy || !Number.isFinite(state.session.time?.busy)) return false
    const current = await oc.getSession(sessionID, signal)
    if (
      ownership(current, turn).nonce !== turn.owner.nonce ||
      current.time?.busy !== state.session.time?.busy ||
      current.time?.idle !== state.session.time?.idle
    )
      return false
    const head = await oc.messagePage(sessionID, { signal })
    if (head.data?.[0]?.id !== (messages[0]?.id ?? inputID) || (await oc.inbox(sessionID, signal)).length) return false
    await oc.interrupt(sessionID, signal)
    await oc.waitIdle(sessionID, 2_000, signal)
    return !(await activity(oc, sessionID, signal)).busy
  } catch {
    return false
  }
}

function reportError(error: unknown, signal: AbortSignal, submitted: boolean, cleanupUnconfirmed = false): never {
  if (error instanceof WorkerProviderError) {
    if (cleanupUnconfirmed && !error.cleanupUnconfirmed) fail(error.message, true)
    throw error
  }
  if (error instanceof OpenCodeRequestError) {
    if (error.status === 401 || error.status === 403) fail(errors.permission, cleanupUnconfirmed)
    if (error.errorType === "SessionNotFoundError") fail(errors.session, cleanupUnconfirmed)
    if (error.errorType === "SessionBusyError") fail(errors.busy, cleanupUnconfirmed)
    if (
      ["AgentNotFoundError", "ProviderNotFoundError", "ModelNotFoundError", "UnsupportedModelError"].includes(
        error.errorType ?? "",
      )
    )
      fail(errors.options, cleanupUnconfirmed)
    if (error.status === 400 || error.status === 409) fail(errors.rejected, cleanupUnconfirmed)
  }
  if (signal.aborted) fail(cleanupUnconfirmed ? errors.unsettled : errors.cancelled, cleanupUnconfirmed)
  return fail(submitted ? errors.unknown : errors.service, cleanupUnconfirmed)
}

export const opencodeWorkerProvider: WorkerProvider<OpenCodeWorkerSettings> = {
  snapshot(config, model) {
    const options = config.opencode
    return { agent: options.agent, model: model ?? options.model }
  },

  async run(input, onEvent) {
    let turn: Turn | undefined
    let phase: "prepare" | "submit" | "wait" = "prepare"
    try {
      turn = await prepare(input, onEvent)
      input.signal.throwIfAborted()
      phase = "submit"
      const accepted = await turn.oc.enqueuePrompt(
        turn.sessionID,
        { id: turn.inputID, text: turn.prompt, metadata: { okashiWorker: turn.owner.nonce } },
        requestSignal(turn.signal),
      )
      if (!ownPending(turn, accepted)) fail(errors.unknown)
      phase = "wait"
      onEvent({ type: "input.accepted", sessionID: turn.sessionID })
      onEvent({ type: "execution.running" })
      const reply = await acceptResult(turn, await waitForTurn(turn, onEvent))
      onEvent({ type: "execution.completed" })
      return reply
    } catch (error) {
      const refused =
        phase === "submit" && error instanceof OpenCodeRequestError && [400, 401, 403, 404, 409].includes(error.status)
      if (turn && phase !== "prepare" && !turn.ended && !refused && !(await cleanup(turn))) {
        unsettled.add(turn.sessionID)
        fail(errors.unsettled, true)
      }
      return reportError(error, input.signal, phase !== "prepare")
    } finally {
      if (turn) running.delete(turn.sessionID)
    }
  },
}
