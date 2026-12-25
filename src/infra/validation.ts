/** 通用配置校验、等待时长约束和提示词拼接。 */

import { z } from "zod"

export const seconds = z.number().int().min(0).max(3600)
export const wait = (fallback: number) => seconds.default(fallback)
export const label = (fallback: string) => z.string().min(1).max(40).default(fallback)

/** 将非空初始提示词拼在消息之前；清空初始提示词表示停用。 */
export function composePrompt(initialPrompt: string, message: string): string {
  const prefix = initialPrompt.trim()
  return prefix ? `${prefix}\n\n${message}` : message
}

/** 把 wait_seconds 夹进 [0, max]，没给就用配置里的默认值。 */
export function clampWait(seconds: number | undefined, fallbackSeconds: number, maxSeconds: number): number {
  const value = seconds === undefined || Number.isNaN(seconds) ? fallbackSeconds : seconds
  return Math.min(Math.max(value, 0), maxSeconds)
}
