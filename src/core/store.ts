/** 本地记录：任务（supervisor ↔ host）和力工（host ↔ worker），各存一类 JSON 文件。 */

import { randomBytes } from "node:crypto"
import { mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

export type TaskStatus = "open" | "running" | "replied" | "failed"
export type WorkerStatus = "running" | "done" | "failed"
export type WorkerHarness = "codex" | "opencode"

export interface Turn {
  /** supervisor 是转给 host 的话，host 是 host 的回话，worker 是力工的回话。 */
  role: "supervisor" | "host" | "worker"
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
  /** 派这个任务给 host 的 supervisor 父会话；host 问小决策时回到这里。 */
  supervisorSession?: string
  /** okashi_wait 开始等待的时间；这时 host 的汇报和提问由等待方直接带回。 */
  waitingSince?: number
  status: TaskStatus
  createdAt: number
  updatedAt: number
  turns: Turn[]
}

/** 力工创建时快照下来的权限设置；之后续接沿用，不随配置改动意外变化。 */
export interface WorkerSettings {
  model: string
  sandboxMode: "read-only" | "workspace-write" | "danger-full-access"
  approvalPolicy: "untrusted" | "on-failure" | "on-request" | "never"
  skipGitRepoCheck: boolean
}

/** OpenCode 力工创建时的设置快照，空值表示沿用原生默认。 */
export interface OpenCodeWorkerSettings {
  agent: string
  model: string
}

/** 力工绑定独立的原生会话，归本轮派活的 host 管。 */
export interface Worker {
  id: string
  title: string
  /** worker 干活的项目目录。 */
  directory: string
  /** 缺省为 Codex，用于读取旧记录。 */
  harness?: WorkerHarness
  /** Codex 原生线程 ID，收到线程事件后写入。 */
  threadID?: string
  /** OpenCode 力工的原生会话，与通知宿主会话分开保存。 */
  workerSessionID?: string
  /** 仅绑定最近一次派活的宿主会话，续派时重新取值。 */
  opencodeSession?: string
  /** 创建时的设置快照；旧 Codex 记录没有就按当前配置。 */
  settings?: WorkerSettings | OpenCodeWorkerSettings
  status: WorkerStatus
  /** 仅记录失败轮次的收尾结果；旧失败缺省视为未确认，不允许续派。 */
  settlement?: "confirmed" | "unconfirmed"
  /** 失败时给 host 看的原因。 */
  error?: string
  createdAt: number
  updatedAt: number
  turns: Turn[]
}

export type QuestionStatus = "waiting" | "answered" | "failed"

/** host 问 supervisor 的一个小决策；问题投进父会话，答复写回这里。 */
export interface Question {
  id: string
  taskID: string
  supervisorSession: string
  question: string
  status: QuestionStatus
  answer?: string
  error?: string
  createdAt: number
  updatedAt: number
  turns: Turn[]
}

export interface Stamped {
  id: string
  createdAt: number
  updatedAt: number
}

/** 任务数据目录，默认 ~/.okashi，可用 OKASHI_HOME 改。 */
export function home(): string {
  return process.env.OKASHI_HOME || join(homedir(), ".okashi")
}

const COLLECTIONS = {
  tasks: { prefix: "t_", pattern: /^t_[0-9a-f]{8}$/ },
  workers: { prefix: "w_", pattern: /^w_[0-9a-f]{8}$/ },
  questions: { prefix: "q_", pattern: /^q_[0-9a-f]{8}$/ },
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

function serialize(record: Stamped, updatedAt = Date.now()): string {
  record.updatedAt = updatedAt
  return JSON.stringify(record, null, 2) + "\n"
}

async function replaceRecord(collection: Collection, tmp: string, path: string): Promise<void> {
  try {
    await rename(tmp, path)
  } catch (error) {
    // Windows 下轮询读取可能短暂占用目标文件，只重试一次替换。
    if (collection === "tasks" || process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM")
      throw error
    await sleep(10)
    await rename(tmp, path)
  }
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
export const listTasks = () => listRecords<Task>("tasks")

/** 锁只覆盖本地读改写；任务和询问最多争用约一秒，力工沿用即时拒绝，不抢占已有锁。 */
async function withRecordLock<T>(collection: Collection, id: string, update: (path: string) => Promise<T>): Promise<T> {
  const path = recordPath(collection, id)
  await mkdir(join(home(), collection), { recursive: true })
  const lockPath = path + (collection === "workers" ? ".dispatch" : ".lock")
  for (let attempt = 0; ; attempt++) {
    let lock
    try {
      lock = await open(lockPath, "wx")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      if (collection === "workers")
        throw new Error(`力工 ${id} 的记录正在派活或写回，请用 worker_status 核对；残留锁须核实原进程后处理`)
      if (attempt >= 50)
        throw new Error(
          `${collection === "tasks" ? "任务" : "询问"} ${id} 的记录正在更新，请稍后重试；残留锁须核对原进程后处理`,
        )
      await sleep(20)
      continue
    }
    try {
      return await update(path)
    } finally {
      try {
        await lock.close()
      } finally {
        await unlink(lockPath)
      }
    }
  }
}

async function writeLockedRecord(
  collection: Collection,
  path: string,
  record: Task | Question | Worker,
): Promise<void> {
  // 力工固定临时路径在短锁内排他创建，已有文件或目录一律保留，避免覆盖旧进程的残留。
  const tmp = collection === "workers" ? `${path}.tmp` : `${path}.${randomBytes(8).toString("hex")}.tmp`
  const file = await open(tmp, "wx")
  try {
    try {
      // 任务时间递增，让 waitingSince 在同一毫秒内也能区分各次等待。
      const updatedAt =
        "sessionID" in record ? Math.max(Date.now(), record.updatedAt + 1, record.waitingSince ?? 0) : Date.now()
      await file.writeFile(serialize(record, updatedAt), "utf8")
    } finally {
      await file.close()
    }
    await replaceRecord(collection, tmp, path)
  } catch (error) {
    await unlink(tmp)
    throw error
  }
}

/** 仅创建新任务，已有记录不能被初始快照覆盖。 */
export async function createTask(task: Task): Promise<Task> {
  return withRecordLock("tasks", task.id, async (path) => {
    if (await loadTask(task.id)) throw new Error(`任务已存在：${task.id}`)
    await writeLockedRecord("tasks", path, task)
    return task
  })
}

/** 锁内读取最新任务并局部修改；回调不得执行异步操作，返回 false 表示不写入。 */
export async function updateTask(id: string, update: (task: Task) => void | boolean): Promise<Task> {
  return withRecordLock("tasks", id, async (path) => {
    const task = await loadTask(id)
    if (!task) throw new Error(`没有这个任务：${id}`)
    if (update(task) !== false) await writeLockedRecord("tasks", path, task)
    return task
  })
}

export function newWorker(directory: string, title: string): Worker {
  const at = now()
  return { id: newID("workers"), title, directory, status: "running", createdAt: at, updatedAt: at, turns: [] }
}

export const loadWorker = (id: string) => loadRecord<Worker>("workers", id)
export const listWorkers = () => listRecords<Worker>("workers")

/** 返回续派阻断原因，不根据错误文案推断原生执行是否停止。 */
export function workerResumeBlocker(worker: Worker): string | undefined {
  if (worker.status === "running") return "本轮仍在执行或收尾，不可抢占；请用 worker_status 核对"
  if (worker.settlement === "unconfirmed" || (worker.status === "failed" && worker.settlement !== "confirmed"))
    return "本轮收尾未确认，仅可查询，不能续派；请先核实原生会话与已有执行结果，再新建力工"
  const sessionID = worker.harness === "opencode" ? worker.workerSessionID : worker.threadID
  if (typeof sessionID !== "string" || !sessionID.trim())
    return "力工缺少原生会话 ID，不能安全续派；请先核实原会话与已有执行结果，再新建力工"
  return undefined
}

/** 新建时拒绝覆盖已有 ID，避免绕过旧轮次的续派限制。 */
export async function createWorker(worker: Worker): Promise<void> {
  await withRecordLock("workers", worker.id, async (path) => {
    if (await loadWorker(worker.id)) throw new Error(`力工已存在：${worker.id}`)
    await writeLockedRecord("workers", path, worker)
  })
}

/** 检查点和终态只写回仍属于本轮的 running 记录，拒绝旧异步操作反写终态或续派轮次。 */
export async function saveWorkerTurn(worker: Worker): Promise<void> {
  await withRecordLock("workers", worker.id, async (path) => {
    const previous = await loadWorker(worker.id)
    const index = worker.turns.findLastIndex((turn) => turn.role === "host")
    const expected = worker.turns[index]
    const actual = previous?.turns[index]
    if (
      !previous ||
      previous.status !== "running" ||
      previous.turns.findLastIndex((turn) => turn.role === "host") !== index ||
      !expected ||
      actual?.role !== "host" ||
      actual.at !== expected.at ||
      actual.text !== expected.text
    )
      throw new Error(`力工 ${worker.id} 的轮次已变化，拒绝写回，请用 worker_status 核对`)
    await writeLockedRecord("workers", path, worker)
  })
}

/** 续派时跨进程互斥，持锁核对轮次，避免两次读取同一终态后重复执行。 */
export async function claimWorkerTurn(worker: Worker): Promise<void> {
  await withRecordLock("workers", worker.id, async (path) => {
    const previous = await loadWorker(worker.id)
    if (!previous) throw new Error(`没有这个力工：${worker.id}`)
    const blocker = workerResumeBlocker(previous)
    if (blocker) throw new Error(blocker)
    if (previous.turns.length !== worker.turns.length - 1)
      throw new Error(`力工 ${worker.id} 的轮次已变化，请用 worker_status 核对`)
    worker.settlement = undefined
    await writeLockedRecord("workers", path, worker)
  })
}

export function newQuestion(taskID: string, supervisorSession: string, question: string): Question {
  const at = now()
  return {
    id: newID("questions"),
    taskID,
    supervisorSession,
    question,
    status: "waiting",
    createdAt: at,
    updatedAt: at,
    turns: [],
  }
}

export const loadQuestion = (id: string) => loadRecord<Question>("questions", id)
export const listQuestions = () => listRecords<Question>("questions")

/** 仅创建新询问，已有记录不能被初始快照覆盖。 */
export async function createQuestion(question: Question): Promise<Question> {
  return withRecordLock("questions", question.id, async (path) => {
    if (await loadQuestion(question.id)) throw new Error(`询问已存在：${question.id}`)
    await writeLockedRecord("questions", path, question)
    return question
  })
}

/** 锁内读取最新询问并局部修改；回调不得执行异步操作，返回 false 表示不写入。 */
export async function updateQuestion(id: string, update: (question: Question) => void | boolean): Promise<Question> {
  return withRecordLock("questions", id, async (path) => {
    const question = await loadQuestion(id)
    if (!question) throw new Error(`没有这个询问：${id}`)
    if (update(question) !== false) await writeLockedRecord("questions", path, question)
    return question
  })
}
