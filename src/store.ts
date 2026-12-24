/** 本地记录：任务（Miyu ↔ Astra）和力工（Astra ↔ Sol），各存一类 JSON 文件。 */

import { randomBytes } from "node:crypto"
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

export type TaskStatus = "open" | "running" | "replied" | "failed"
export type WorkerStatus = "running" | "done" | "failed"

export interface Turn {
  /** miyu 是转给 Astra 的话，astra 是 Astra 的回话，sol 是力工的回话。 */
  role: "miyu" | "astra" | "sol"
  text: string
  at: number
}

export interface Task {
  id: string
  title: string
  /** OpenCode 会话所在的项目目录。 */
  directory: string
  /** 绑定到本任务的 OpenCode 会话 ID。 */
  sessionID: string
  status: TaskStatus
  createdAt: number
  updatedAt: number
  turns: Turn[]
}

/** 一个力工就是一段 Codex 会话（thread），归 Astra 管。 */
export interface Worker {
  id: string
  title: string
  /** Sol 干活的项目目录。 */
  directory: string
  /** Codex thread ID；第一轮跑完后才有。 */
  threadID?: string
  status: WorkerStatus
  /** 失败时给 Astra 看的原因。 */
  error?: string
  createdAt: number
  updatedAt: number
  turns: Turn[]
}

export interface Stamped {
  id: string
  createdAt: number
  updatedAt: number
  turns: Turn[]
}

/** 任务数据目录，默认 ~/.okashi，可用 OKASHI_HOME 改。 */
export function home(): string {
  return process.env.OKASHI_HOME || join(homedir(), ".okashi")
}

const COLLECTIONS = {
  tasks: { prefix: "t_", pattern: /^t_[0-9a-f]{8}$/ },
  workers: { prefix: "w_", pattern: /^w_[0-9a-f]{8}$/ },
} as const

type Collection = keyof typeof COLLECTIONS

function recordPath(collection: Collection, id: string): string {
  const { pattern } = COLLECTIONS[collection]
  if (!pattern.test(id)) throw new Error(`记录 ID 不合法：${id}`)
  return join(home(), collection, `${id}.json`)
}

function newID(collection: Collection): string {
  return `${COLLECTIONS[collection].prefix}${randomBytes(4).toString("hex")}`
}

async function loadRecord<T>(collection: Collection, id: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(recordPath(collection, id), "utf8")) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

async function saveRecord<T extends Stamped>(collection: Collection, record: T): Promise<void> {
  const dir = join(home(), collection)
  await mkdir(dir, { recursive: true })
  const path = recordPath(collection, record.id)
  const tmp = `${path}.tmp`
  record.updatedAt = Date.now()
  await writeFile(tmp, JSON.stringify(record, null, 2) + "\n", "utf8")
  await rename(tmp, path)
}

async function listRecords<T>(collection: Collection): Promise<T[]> {
  const dir = join(home(), collection)
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
  const records: T[] = []
  for (const name of names) {
    if (!name.endsWith(".json")) continue
    try {
      records.push(JSON.parse(await readFile(join(dir, name), "utf8")) as T)
    } catch {
      // 坏掉的记录跳过，不让一个文件拖垮整个列表。
    }
  }
  return records.sort((a, b) => (b as Stamped).updatedAt - (a as Stamped).updatedAt)
}

function now(): number {
  return Date.now()
}

export function newTask(directory: string, sessionID: string, title: string): Task {
  const at = now()
  return { id: newID("tasks"), title, directory, sessionID, status: "open", createdAt: at, updatedAt: at, turns: [] }
}

export const loadTask = (id: string) => loadRecord<Task>("tasks", id)
export const saveTask = (task: Task) => saveRecord("tasks", task)
export const listTasks = () => listRecords<Task>("tasks")

export function newWorker(directory: string, title: string): Worker {
  const at = now()
  return { id: newID("workers"), title, directory, status: "running", createdAt: at, updatedAt: at, turns: [] }
}

export const loadWorker = (id: string) => loadRecord<Worker>("workers", id)
export const saveWorker = (worker: Worker) => saveRecord("workers", worker)
export const listWorkers = () => listRecords<Worker>("workers")
