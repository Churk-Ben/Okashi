import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { createInterface } from "node:readline"

// 调用：node fake-acp.js <场景> [审计文件]；会话数据只写入审计文件旁的隔离夹具。
const [scenario = "complete", tracePath] = process.argv.slice(2)
const statePath = tracePath && `${tracePath}.sessions.json`
const sessions = statePath && existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {}
const permissions = new Map()
let pendingPrompt
let permissionID = 0

function record(direction, message) {
  if (tracePath) appendFileSync(tracePath, JSON.stringify({ direction, ...message }) + "\n")
}

function send(message) {
  const packet = { jsonrpc: "2.0", ...message }
  record("out", packet)
  process.stdout.write(JSON.stringify(packet) + "\n")
}

function result(id, value) {
  send({ id, result: value })
}

function failure(id, code = -32602) {
  send({ id, error: { code, message: "PRIVATE_ACP_ERROR Bearer fake-secret" } })
}

function persist() {
  if (statePath) writeFileSync(statePath, JSON.stringify(sessions))
}

function configOptions(session) {
  if (scenario === "unknown-default") return []
  return [
    {
      id: "model",
      name: "模型",
      category: "model",
      type: "select",
      currentValue: session.model,
      options: [
        { value: "fake-default", name: "默认模型" },
        { value: "fake-selected", name: "指定模型" },
      ],
    },
    {
      id: "mode",
      name: "权限",
      category: "mode",
      type: "select",
      currentValue: session.mode,
      options: [
        { value: "read-only", name: "只读" },
        { value: "workspace-write", name: "工作区写入" },
      ],
    },
  ]
}

function update(sessionId, value) {
  send({ method: "session/update", params: { sessionId, update: value } })
}

function text(sessionId, messageId, value, sessionUpdate = "agent_message_chunk") {
  update(sessionId, {
    sessionUpdate,
    ...(messageId === undefined ? {} : { messageId }),
    content: { type: "text", text: value },
  })
}

function disconnect() {
  input.close()
  process.stdin.destroy()
  process.stdout.end(() => process.exit(0))
}

async function prompt(message) {
  const { sessionId, prompt } = message.params
  if (!sessions[sessionId]) return failure(message.id)
  pendingPrompt = message
  if (scenario === "cancel" || scenario === "cancel-unconfirmed") return
  if (scenario === "partial-error" || scenario === "partial-disconnect") {
    text(sessionId, "partial", "PRIVATE_PARTIAL_REPLY")
    process.stderr.write("PRIVATE_STDERR Bearer fake-secret\n")
    if (scenario === "partial-disconnect") disconnect()
    else failure(message.id, -32603)
    return
  }
  if (scenario === "ambiguous") {
    text(sessionId, undefined, "无边界的第一段")
    text(sessionId, undefined, "无边界的第二段")
  } else if (scenario === "empty") {
    text(sessionId, "thought", "PRIVATE_THOUGHT", "agent_thought_chunk")
  } else {
    // 权限列表先放允许与永久拒绝，确保客户端依据 kind 选择单次拒绝。
    const id = `permission-${++permissionID}`
    const response = new Promise((resolve) => permissions.set(id, resolve))
    send({
      id,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: "tool_permission", title: "PRIVATE_PERMISSION", status: "pending" },
        options: [
          { optionId: "permit", name: "允许", kind: "allow_once" },
          { optionId: "deny-forever", name: "永久拒绝", kind: "reject_always" },
          { optionId: "deny-once", name: "单次拒绝", kind: "reject_once" },
        ],
      },
    })
    await response
    text(sessionId, "intermediate", "PRIVATE_INTERMEDIATE")
    text(sessionId, "final", "收到：")
    text(sessionId, "thought", "PRIVATE_THOUGHT", "agent_thought_chunk")
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tool_result",
      title: "PRIVATE_TOOL",
      kind: "read",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "PRIVATE_TOOL_OUTPUT" } }],
    })
    text(`${sessionId}-child`, "child", "PRIVATE_CHILD")
    text(
      sessionId,
      "final",
      prompt
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join(""),
    )
    // 末尾的思考、工具和子会话事件不能挤掉主会话最终正文。
    text(sessionId, "thought-tail", "PRIVATE_THOUGHT_TAIL", "agent_thought_chunk")
    update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tool_result",
      status: "completed",
      rawOutput: "PRIVATE_TOOL_TAIL",
    })
    text(`${sessionId}-child`, "child-tail", "PRIVATE_CHILD_TAIL")
  }
  pendingPrompt = undefined
  result(message.id, { stopReason: "end_turn" })
}

async function receive(message) {
  record("in", message)
  if (!message.method) {
    permissions.get(message.id)?.(message)
    permissions.delete(message.id)
    return
  }
  const { id, method, params } = message
  if (method === "initialize") {
    result(id, {
      protocolVersion: 1,
      agentInfo: { name: "okashi-fake-acp", version: "1" },
      agentCapabilities: { loadSession: true, sessionCapabilities: scenario === "load-only" ? {} : { resume: {} } },
      authMethods: [],
    })
  } else if (method === "session/new") {
    const sessionId = `fake_session_${process.pid}`
    sessions[sessionId] = { cwd: params.cwd, model: "fake-default", mode: "read-only" }
    persist()
    result(id, { sessionId, configOptions: configOptions(sessions[sessionId]) })
  } else if (method === "session/resume" || method === "session/load") {
    const session = sessions[params.sessionId]
    if (!session || session.cwd !== params.cwd || (method === "session/resume" && scenario === "resume-error")) {
      return failure(id, -32000)
    }
    if (scenario === "resume-drift") session.mode = "workspace-write"
    if (method === "session/load") {
      // 与新一轮故意复用消息 ID，确保回放在投递前被清空。
      text(params.sessionId, "final", "PRIVATE_HISTORY")
      text(params.sessionId, "old-user", "PRIVATE_OLD_PROMPT", "user_message_chunk")
    }
    result(id, { configOptions: configOptions(session) })
  } else if (method === "session/set_config_option") {
    const session = sessions[params.sessionId]
    const option = session && configOptions(session).find((item) => item.id === params.configId)
    if (!option || !option.options.some((item) => item.value === params.value)) return failure(id)
    if (scenario !== "ignore-option") session[params.configId] = params.value
    persist()
    result(id, { configOptions: configOptions(session) })
  } else if (method === "session/prompt") {
    await prompt(message)
  } else if (method === "session/cancel") {
    if (!pendingPrompt || pendingPrompt.params.sessionId !== params.sessionId) return
    if (scenario === "cancel-unconfirmed") return disconnect()
    result(pendingPrompt.id, { stopReason: "cancelled" })
    pendingPrompt = undefined
  } else if (id !== undefined) {
    failure(id, -32601)
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
input.on("line", (line) => {
  const message = JSON.parse(line)
  receive(message).catch(() => failure(message.id, -32603))
})
