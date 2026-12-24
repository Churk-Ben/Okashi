/** 任务记录：一个 Okashi 任务对应一个 OpenCode 会话，存在本地 JSON 文件里。 */

import { randomBytes } from "node:crypto"
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

export type TaskStatus = "open" | "running" | "replied" | "failed"

export interface Turn {
  /** miyu 是转给 Astra 的话，astra 是 Astra 的回话。 */
  role: "miyu" | "astra"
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

const ID_PATTERN = /^t_[0-9a-f]{8}$/

/** 任务数据目录，默认 ~/.okashi，可用 OKASHI_HOME 改。 */
export function home(): string {
  return process.env.OKASHI_HOME || join(homedir(), ".okashi")
}

function tasksDir(): string {
  return join(home(), "tasks")
}

function taskPath(id: string): string {
  if (!ID_PATTERN.test(id)) throw new Error(`任务 ID 不合法：${id}`)
  return join(tasksDir(), `${id}.json`)
}

export function newTask(directory: string, sessionID: string, title: string): Task {
  const now = Date.now()
  return {
    id: `t_${randomBytes(4).toString("hex")}`,
    title,
    directory,
    sessionID,
    status: "open",
    createdAt: now,
    updatedAt: now,
    turns: [],
  }
}

export async function loadTask(id: string): Promise<Task | undefined> {
  try {
    return JSON.parse(await readFile(taskPath(id), "utf8")) as Task
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

export async function saveTask(task: Task): Promise<void> {
  await mkdir(tasksDir(), { recursive: true })
  const path = taskPath(task.id)
  const tmp = `${path}.tmp`
  task.updatedAt = Date.now()
  await writeFile(tmp, JSON.stringify(task, null, 2) + "\n", "utf8")
  await rename(tmp, path)
}

export async function listTasks(): Promise<Task[]> {
  let names: string[]
  try {
    names = await readdir(tasksDir())
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
  const tasks: Task[] = []
  for (const name of names) {
    if (!name.endsWith(".json")) continue
    try {
      tasks.push(JSON.parse(await readFile(join(tasksDir(), name), "utf8")) as Task)
    } catch {
      // 坏掉的记录跳过，不让一个文件拖垮整个列表。
    }
  }
  return tasks.sort((a, b) => b.updatedAt - a.updatedAt)
}
