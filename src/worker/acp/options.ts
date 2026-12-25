/** 按 ACP 的真实配置 ID 和值校验选择项；分组只影响展示，不参与名称匹配。 */

import type { SessionConfigOption } from "@agentclientprotocol/sdk"
import { WorkerExecutionError, type AgentProfile } from "../api.js"

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function invalid(): never {
  throw new WorkerExecutionError("ACP 配置选项无效或不匹配，请核对 agent 的配置 ID 与可选值")
}

export function requestedOptions(profile: AgentProfile): Record<string, string> {
  const requested: Record<string, string> = Object.create(null)
  for (const [id, value] of Object.entries(profile.options)) {
    if (!id || typeof value !== "string") invalid()
    requested[id] = value
  }
  if (profile.model) {
    if (Object.hasOwn(requested, "model") && requested.model !== profile.model) invalid()
    requested.model = profile.model
  }
  return requested
}

export function readOptions(options: SessionConfigOption[] | null | undefined) {
  const values: Record<string, string> = Object.create(null)
  const choices = new Map<string, Set<string>>()
  if (options !== undefined && options !== null && !Array.isArray(options)) invalid()
  for (const option of options ?? []) {
    if (
      !isRecord(option) ||
      typeof option.id !== "string" ||
      !option.id ||
      choices.has(option.id) ||
      option.type !== "select" ||
      typeof option.currentValue !== "string" ||
      !Array.isArray(option.options)
    )
      invalid()
    const available = new Set<string>()
    for (const entry of option.options) {
      if (!isRecord(entry)) invalid()
      const group = "group" in entry
      if (group && (typeof entry.group !== "string" || !Array.isArray(entry.options))) invalid()
      for (const choice of group ? entry.options : [entry]) {
        if (!isRecord(choice) || typeof choice.value !== "string" || available.has(choice.value)) invalid()
        available.add(choice.value)
      }
    }
    if (!available.has(option.currentValue)) invalid()
    values[option.id] = option.currentValue
    choices.set(option.id, available)
  }
  return { values, choices }
}

export function requireChoices(state: ReturnType<typeof readOptions>, requested: Record<string, string>): void {
  for (const [id, value] of Object.entries(requested)) {
    if (!state.choices.get(id)?.has(value)) invalid()
  }
}

export function requireSelected(actual: Record<string, string>, requested: Record<string, string>): void {
  for (const [id, value] of Object.entries(requested)) {
    if (!Object.hasOwn(actual, id) || actual[id] !== value) invalid()
  }
}

export function requireEffective(actual: Record<string, string>, expected: Record<string, string>): void {
  if (!isRecord(expected) || Object.keys(actual).length !== Object.keys(expected).length)
    throw new WorkerExecutionError("ACP 会话的实际设置已漂移或无法确认，不能续派，请核对原会话")
  for (const [id, value] of Object.entries(expected)) {
    if (typeof value !== "string" || !Object.hasOwn(actual, id) || actual[id] !== value)
      throw new WorkerExecutionError("ACP 会话的实际设置已漂移或无法确认，不能续派，请核对原会话")
  }
}
