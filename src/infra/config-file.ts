/** TOML 配置读取与缓存：没有文件时使用 schema 默认值，读取或校验失败时不回退。 */

import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { parse, TomlError } from "smol-toml"
import type { ZodSafeParseResult, ZodType } from "zod"
import { home } from "./paths.js"
import { SafeError } from "./safety.js"

export function configPath(): string {
  return process.env.OKASHI_CONFIG || join(home(), "config.toml")
}

/** 只按校验器的问题代码分类，不读取可能包含配置键值的消息和路径。 */
function issueCategory(code: string): string {
  switch (code) {
    case "invalid_type":
      return "类型不匹配"
    case "too_small":
      return "低于允许范围"
    case "too_big":
      return "超出允许范围"
    case "unrecognized_keys":
      return "存在不支持的字段"
    case "invalid_key":
      return "键不符合约束"
    case "invalid_format":
      return "格式不符合约束"
    case "invalid_value":
    case "invalid_union":
      return "取值不符合约束"
    default:
      return "不符合配置约束"
  }
}

/** 为固定 schema 创建加载器；每次读取按配置路径、修改时间和大小判断是否复用缓存。 */
export function createConfigLoader<T>(schema: ZodType<T>): () => Promise<T> {
  let cached: { key: string; config: T } | undefined

  return async () => {
    const path = configPath()
    let key = `${path}|none`
    let text: string | undefined
    try {
      const info = await stat(path)
      key = `${path}|${info.mtimeMs}|${info.size}`
      if (cached?.key === key) return cached.config
      text = await readFile(path, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw new SafeError("Okashi 配置读取失败，请检查配置文件是否可读")
      if (cached?.key === key) return cached.config
    }

    let raw: unknown = {}
    if (text !== undefined) {
      try {
        raw = parse(text)
      } catch (error) {
        // TOML 异常的正文和 codeblock 会包含源文件及相邻行，只接受合法的数字位置。
        if (
          error instanceof TomlError &&
          Number.isSafeInteger(error.line) &&
          error.line > 0 &&
          Number.isSafeInteger(error.column) &&
          error.column > 0
        )
          throw new SafeError(`Okashi 配置解析失败（行 ${error.line}，列 ${error.column}）`)
        throw new SafeError("Okashi 配置解析失败")
      }
    }

    let result: ZodSafeParseResult<T>
    try {
      result = schema.safeParse(raw)
    } catch {
      throw new SafeError("Okashi 配置校验失败：校验器异常")
    }
    if (!result.success) {
      const issues = result.error.issues
        .map((issue, index) => `问题 ${index + 1}：${issueCategory(issue.code)}`)
        .join("；")
      throw new SafeError(`Okashi 配置校验失败：${issues}`)
    }
    const config = result.data
    cached = { key, config }
    return config
  }
}
