/** 仅用于可公开的本地诊断；不得拼接外部异常、命令、配置原文或连接信息。 */
export class SafeError extends Error {}

/** 未分类异常可能含响应体、文件路径或配置片段，跨端只传安全诊断。 */
export function safeMessage(error: unknown): string {
  if (error instanceof SafeError) return redact(error.message)
  if (error instanceof Error && error.name === "TimeoutError") return "请求超时，请核对执行状态"
  return "操作失败，请核对本地配置、服务状态与记录"
}

/** 不改写指令或首答，避免改变授权含义或让不同答复在脱敏后看起来相同。 */
export function rejectCredentials(...values: (string | undefined)[]): void {
  if (values.some((value) => value !== undefined && redact(value) !== value))
    throw new SafeError("检测到疑似凭证，未保存或投递；请移除凭证后再提交")
}

/** 自由文本只过滤可识别的凭证格式；不用于净化任意远端异常。 */
export function redact(text: string): string {
  return text
    .replace(/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, "[已隐藏私钥]")
    .replace(/(\b[a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/?#]+@/gi, "$1[已隐藏]@")
    .replace(/(\b(?:proxy-)?authorization["']?[ \t]*[:=][ \t]*["']?)[^\r\n"']+/gi, "$1[已隐藏]")
    .replace(/(\b(?:set-cookie|cookie)[ \t]*:[ \t]*)[^\r\n]+/gi, "$1[已隐藏]")
    .replace(/\bBearer[ \t]+[a-z0-9._~+/-]{8,}=*/gi, "Bearer [已隐藏]")
    .replace(
      /((?:\b|(?<=_))(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|token|signature)["']?[ \t]*[:=][ \t]*)("(?:\\.|[^"\\\r\n])*"?|'[^'\r\n]*'?|[^\s,;&#"'<>]+)/gi,
      (match, prefix: string, value: string) => {
        if (prefix.includes(":") && /^(?:number|string|boolean|unknown)$/.test(value)) return match
        const quote = /^["']/.test(value) ? value[0] : ""
        return `${prefix}${quote}[已隐藏]${quote}`
      },
    )
    .replace(/\b(?:sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,})/gi, "[已隐藏密钥]")
}
