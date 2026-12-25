/** 官方 ACP v1 客户端：每轮独占进程，核对会话、设置、正文和取消终态。 */

import { client, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk"
import type { ClientConnection, PromptResponse, SessionConfigOption } from "@agentclientprotocol/sdk"
import { resolve } from "node:path"
import { WorkerExecutionError, type WorkerExecutor } from "../api.js"
import { ReplyText } from "./messages.js"
import {
  isRecord,
  readOptions,
  requestedOptions,
  requireChoices,
  requireEffective,
  requireSelected,
} from "./options.js"
import { checkedStream, startProcess, within } from "./process.js"

const stopReasons = new Set(["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"])

export const acpExecutor: WorkerExecutor = {
  async run(input) {
    let connection: ClientConnection | undefined
    let owned: ReturnType<typeof startProcess> | undefined
    let sessionID = input.sessionID
    let phase: "prepare" | "ready" | "prompt" | "closed" = "prepare"
    let effective: Record<string, string> | undefined
    let pendingPrompt: Promise<PromptResponse> | undefined
    let cancellation: Promise<void> | undefined
    let terminal = false
    let failure: WorkerExecutionError | undefined
    let problem: WorkerExecutionError | undefined
    let reply: string | undefined
    let cleaned = true
    let signalFailure!: (error: WorkerExecutionError) => void
    const failed = new Promise<WorkerExecutionError>((resolve) => {
      signalFailure = resolve
    })
    let signalAbort!: () => void
    const aborted = new Promise<void>((resolve) => {
      signalAbort = resolve
    })
    const text = new ReplyText()
    const cancelled = () => new WorkerExecutionError("ACP 本轮已停止等待并请求取消，请核对已有执行结果")
    const fault = (error: WorkerExecutionError) => {
      if (phase === "closed" || failure) return
      failure = error
      signalFailure(error)
    }
    const check = () => {
      if (input.signal.aborted) throw cancelled()
      if (failure) throw failure
    }
    const progress = (event: string) => {
      try {
        input.onProgress(event)
      } catch {
        fault(new WorkerExecutionError("ACP 进度登记失败，请核对本轮记录与原会话"))
      }
    }
    const cancelPrompt = () => {
      if (!pendingPrompt || terminal || !connection || !sessionID || cancellation) return
      const cancelFailed = () => {
        fault(new WorkerExecutionError("ACP 取消消息投递失败，请核对原会话的执行结果"))
      }
      try {
        cancellation = connection.agent
          .notify(methods.agent.session.cancel, { sessionId: sessionID })
          .catch(cancelFailed)
      } catch {
        cancellation = Promise.resolve()
        cancelFailed()
      }
    }
    const onAbort = () => {
      signalAbort()
      cancelPrompt()
    }
    input.signal.addEventListener("abort", onAbort, { once: true })

    /** 不取消 SDK 的原请求 Promise，取消后仍用它等待真实协议终态。 */
    const guarded = async <T>(request: Promise<T>, timeout = true): Promise<T> => {
      let timer: NodeJS.Timeout | undefined
      try {
        const waits = [
          request,
          failed.then((error): never => {
            throw error
          }),
          aborted.then((): never => {
            throw cancelled()
          }),
        ]
        if (timeout)
          waits.push(
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new WorkerExecutionError("ACP 会话准备请求超时，请核对服务与原会话")),
                10_000,
              )
            }),
          )
        return await Promise.race(waits)
      } finally {
        clearTimeout(timer)
      }
    }

    try {
      check()
      const { profile } = input
      if (
        !profile.enabled ||
        typeof profile.command !== "string" ||
        !profile.command.trim() ||
        !Array.isArray(profile.args) ||
        profile.args.some((value) => typeof value !== "string") ||
        typeof profile.model !== "string" ||
        !isRecord(profile.options)
      )
        throw new WorkerExecutionError("ACP agent 档案无效或未启用，请核对本地可执行程序与配置")
      if (sessionID !== undefined && (typeof sessionID !== "string" || !sessionID.trim() || !input.effective))
        throw new WorkerExecutionError("ACP 原生会话标识或设置快照缺失，不能安全续派，请核对原会话")
      const requested = requestedOptions(profile)
      const cwd = resolve(input.directory)
      owned = startProcess(profile, cwd, () => {
        fault(new WorkerExecutionError("ACP stdio 连接异常或子进程提前退出，请核对原会话"))
      })
      const stream = checkedStream(ndJsonStream(owned.output, owned.input), () => {
        fault(new WorkerExecutionError("ACP 收到无法归属的协议响应，请核对原会话"))
      })
      connection = client()
        .onRequest(methods.client.session.requestPermission, ({ params }) => {
          const reject = params.options.find((option) => option.kind === "reject_once")
          if (
            phase !== "prompt" ||
            input.signal.aborted ||
            params.sessionId !== sessionID ||
            !reject ||
            params.options.filter((option) => option.optionId === reject.optionId).length !== 1
          )
            return { outcome: { outcome: "cancelled" } }
          return { outcome: { outcome: "selected", optionId: reject.optionId } }
        })
        .onRequest("*", () => {
          throw new RequestError(-32601, "ACP 客户端未开放此能力")
        })
        .onNotification("*", ({ method, params }) => {
          if (method !== methods.client.session.update || phase === "closed" || phase === "prepare") return
          if (!isRecord(params) || typeof params.sessionId !== "string") {
            fault(new WorkerExecutionError("ACP 会话事件格式无效，请核对原会话"))
            return
          }
          if (params.sessionId !== sessionID) return
          try {
            const update = params.update
            if (!isRecord(update) || typeof update.sessionUpdate !== "string")
              throw new WorkerExecutionError("ACP 会话事件格式无效，请核对原会话")
            if (update.sessionUpdate === "config_option_update" && effective) {
              if (!Array.isArray(update.configOptions))
                throw new WorkerExecutionError("ACP 实际设置无法确认，请核对原会话")
              requireEffective(readOptions(update.configOptions as SessionConfigOption[]).values, effective)
            }
            if (update.sessionUpdate === "current_mode_update" && effective && Object.hasOwn(effective, "mode"))
              requireSelected({ mode: update.currentModeId as string }, { mode: effective.mode })
            if (phase !== "prompt") return
            if (update.sessionUpdate === "notice" && update.severity === "error")
              throw new WorkerExecutionError("ACP agent 报告本轮执行错误，请核对原会话")
            if (update.sessionUpdate === "agent_message_chunk") {
              text.add(update)
              progress("agent_message_chunk")
            }
            if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
              progress(update.sessionUpdate)
          } catch (error) {
            fault(
              error instanceof WorkerExecutionError
                ? error
                : new WorkerExecutionError("ACP 会话事件无效，请核对原会话"),
            )
          }
        })
        .connect(stream)
      void connection.closed.then(() => {
        fault(new WorkerExecutionError("ACP 连接在本轮结束前断开，请核对原会话"))
      })
      const agent = connection.agent
      const init = await guarded(
        agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        }),
      )
      if (init?.protocolVersion !== 1) throw new WorkerExecutionError("ACP agent 未协商稳定 v1 协议，请核对 agent 版本")
      check()
      let setup: { configOptions?: SessionConfigOption[] | null }
      if (sessionID === undefined) {
        const created = await guarded(agent.request(methods.agent.session.new, { cwd, mcpServers: [] }))
        if (typeof created?.sessionId !== "string" || !created.sessionId.trim())
          throw new WorkerExecutionError("ACP agent 未返回有效会话标识，请核对本轮记录")
        sessionID = created.sessionId
        // 首次 ID 必须先持久化；检查点失败或期间取消都不能继续投递。
        try {
          await input.onSession(sessionID)
        } catch {
          throw new WorkerExecutionError("ACP 原生会话 ID 保存失败，请核对记录与原会话")
        }
        check()
        setup = created
        progress("session.created")
      } else {
        const capabilities = init.agentCapabilities
        if (capabilities?.sessionCapabilities?.resume) {
          setup = await guarded(
            agent.request(methods.agent.session.resume, { sessionId: sessionID, cwd, mcpServers: [] }),
          )
          progress("session.resumed")
        } else if (capabilities?.loadSession === true) {
          setup =
            (await guarded(agent.request(methods.agent.session.load, { sessionId: sessionID, cwd, mcpServers: [] }))) ??
            {}
          progress("session.loaded")
        } else {
          throw new WorkerExecutionError("ACP agent 不支持恢复已有会话；不会新建或重新投递")
        }
      }
      check()
      let state = readOptions(setup?.configOptions)
      if (input.sessionID !== undefined) {
        requireEffective(state.values, input.effective!)
        requireSelected(state.values, requested)
      }
      // 续派只核对已恢复的原生设置，避免重复设置触发模式或模型切换。
      const remaining = new Map(input.sessionID === undefined ? Object.entries(requested) : [])
      while (remaining.size) {
        const id = [...state.choices.keys()].find((key) => remaining.has(key))
        if (id === undefined) throw new WorkerExecutionError("ACP agent 未提供所需配置 ID，请核对模型与选项")
        const value = remaining.get(id)!
        requireChoices(state, { [id]: value })
        check()
        const selected = await guarded(
          agent.request(methods.agent.session.setConfigOption, { sessionId: sessionID, configId: id, value }),
        )
        if (!Array.isArray(selected?.configOptions))
          throw new WorkerExecutionError("ACP agent 未返回设置选择结果，请核对原会话")
        state = readOptions(selected.configOptions)
        requireSelected(state.values, { [id]: value })
        remaining.delete(id)
      }
      requireSelected(state.values, requested)
      const capabilities = init.agentCapabilities
      if (
        capabilities?.sessionCapabilities?.options &&
        (capabilities.loadSession || capabilities.sessionCapabilities.resume)
      ) {
        const actual = await guarded(agent.request(methods.agent.session.options, { cwd, sessionId: sessionID }))
        const reread = readOptions(actual?.configOptions)
        requireEffective(reread.values, state.values)
        state = reread
      }
      if (!state.values.model?.trim()) throw new WorkerExecutionError("ACP agent 未提供可确认的 model 选项，已拒绝投递")
      if (input.sessionID !== undefined) requireEffective(state.values, input.effective!)
      effective = state.values
      phase = "ready"
      check()
      try {
        await input.onSession(sessionID, { ...effective })
      } catch {
        throw new WorkerExecutionError("ACP 会话设置检查点保存失败，请核对记录与原会话")
      }
      check()
      progress("configuration.confirmed")
      check()
      phase = "prompt"
      pendingPrompt = agent
        .request(methods.agent.session.prompt, { sessionId: sessionID, prompt: [{ type: "text", text: input.prompt }] })
        .then((response) => {
          if (!response || !stopReasons.has(response.stopReason))
            throw new WorkerExecutionError("ACP 本轮缺少可靠执行终态，请核对原会话")
          terminal = true
          return response
        })
      progress("execution.running")
      const response = await guarded(pendingPrompt, false)
      check()
      if (response.stopReason !== "end_turn")
        throw new WorkerExecutionError("ACP 本轮未正常完成，请核对原会话的停止原因与已有执行结果")
      reply = text.result()
      progress("execution.completed")
      check()
    } catch (error) {
      problem =
        error instanceof WorkerExecutionError
          ? error
          : new WorkerExecutionError("ACP 会话或执行请求失败，请核对安装、配置、授权与原会话")
    } finally {
      // 取消通知成功不等于已停止；只接受原 prompt 的协议终态，不以 EOF 或 kill 代替。
      if (pendingPrompt && !terminal) {
        cancelPrompt()
        try {
          await within(pendingPrompt, 2_000)
        } catch {
          // 原始异常可能包含认证信息，只用结构化的终态标记决定是否确认收尾。
        }
      }
      phase = "closed"
      input.signal.removeEventListener("abort", onAbort)
      owned?.beginClose()
      try {
        connection?.close()
      } catch {
        cleaned = false
      }
      try {
        if (owned) cleaned = (await owned.close()) && cleaned
      } catch {
        cleaned = false
      }
    }
    const unconfirmed = !cleaned || (!terminal && (pendingPrompt !== undefined || input.sessionID !== undefined))
    if (problem) throw new WorkerExecutionError(problem.message, problem.cleanupUnconfirmed || unconfirmed)
    if (!cleaned) throw new WorkerExecutionError("ACP 子进程收尾未确认，请核对本轮执行与自有进程", true)
    return reply!
  },
}
