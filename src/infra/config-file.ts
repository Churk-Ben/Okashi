/** TOML 配置读取与缓存：没有文件时使用 schema 默认值，读取或校验失败时不回退。 */

import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { parse } from "smol-toml"
import type { ZodType } from "zod"
import { home } from "./paths.js"

export function configPath(): string {
  return process.env.OKASHI_CONFIG || join(home(), "config.toml")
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
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      if (cached?.key === key) return cached.config
    }

    let config: T
    if (text === undefined) {
      config = schema.parse({})
    } else {
      let raw: unknown
      try {
        raw = parse(text)
      } catch (error) {
        throw new Error(`Okashi 配置解析失败（${path}）：${(error as Error).message}`)
      }
      const result = schema.safeParse(raw)
      if (!result.success) {
        const issues = result.error.issues
          .map((issue) => `${issue.path.join(".") || "(根)"}：${issue.message}`)
          .join("；")
        throw new Error(`Okashi 配置有问题（${path}）：${issues}`)
      }
      config = result.data
    }
    cached = { key, config }
    return config
  }
}
