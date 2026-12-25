/** JSON 文件读写、排他锁与原子替换；路径、内容和重试策略由调用方提供。 */

import { mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

export async function readRecord<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

/** 只读取 JSON 文件；无法读取或解析的文件跳过，缺少目录时返回空列表。 */
export async function readRecords<T>(directory: string): Promise<T[]> {
  let names: string[]
  try {
    names = await readdir(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
  const records: T[] = []
  for (const name of names) {
    if (!name.endsWith(".json")) continue
    try {
      records.push(JSON.parse(await readFile(join(directory, name), "utf8")) as T)
    } catch {
      // 单个文件损坏或无法读取不阻断其余文件。
    }
  }
  return records
}

/** 排他创建锁文件，仅清理由本次调用创建的锁，不抢占已有锁。 */
export async function withFileLock<T>(
  path: string,
  options: { retries: number; retryDelayMs: number; busyError: () => Error },
  update: () => Promise<T>,
): Promise<T> {
  await mkdir(dirname(path), { recursive: true })
  for (let attempt = 0; ; attempt++) {
    let lock
    try {
      lock = await open(path, "wx")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      if (attempt >= options.retries) throw options.busyError()
      await sleep(options.retryDelayMs)
      continue
    }
    try {
      return await update()
    } finally {
      try {
        await lock.close()
      } finally {
        await unlink(path)
      }
    }
  }
}

/** 排他创建临时文件后序列化并替换目标，异常只清理本次创建的临时文件。 */
export async function writeRecord(
  path: string,
  options: {
    temporaryPath: string
    serialize: () => string
    renameRetryDelay: (error: unknown) => number | undefined
  },
): Promise<void> {
  const file = await open(options.temporaryPath, "wx")
  try {
    try {
      await file.writeFile(options.serialize(), "utf8")
    } finally {
      await file.close()
    }
    try {
      await rename(options.temporaryPath, path)
    } catch (error) {
      const delay = options.renameRetryDelay(error)
      if (delay === undefined) throw error
      await sleep(delay)
      await rename(options.temporaryPath, path)
    }
  } catch (error) {
    await unlink(options.temporaryPath)
    throw error
  }
}
