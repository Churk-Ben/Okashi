/** 宿主的任务、询问与派活记录：维护轮次、路径和持久化策略。 */

import { randomBytes } from "node:crypto"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { home } from "../infra/paths.js"
import { SafeError } from "../infra/safety.js"
import { readRecord, readRecords, withFileLock, writeRecord } from "../infra/records.js"

export type TaskStatus = "open" | "running" | "replied" | "failed"
export type WorkerStatus = "running" | "done" | "failed"
export type Submission = "pending" | "accepted" | "unknown" | "rejected"

export interface Turn {
  /** supervisor 是转给 host 的话，host 是 host 的回话，worker 是力工的回话。 */
  role: "supervisor" | "host" | "worker"
  text: string
  at: number
  /** 宿主回话与同一任务的询问共用递增序号。 */
  event?: number
  /** 只在转达轮次记录发往 OpenCode 的输入 ID 及其提交回执。 */
  inputID?: string
  submission?: Submission
  execution?: "succeeded" | "failed" | "interrupted" | "unconfirmed"
  replySource?: "report" | "native"
}

interface TaskWait {
  id: string
  turn: number
  nextEvent: number
  expiresAt: number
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
  event?: number
  waits?: TaskWait[]
  status: TaskStatus
  createdAt: number
  updatedAt: number
  turns: Turn[]
}

/** 力工绑定独立的原生会话，归本轮派活的 host 管。 */
export interface Worker {
  id: string
  title: string
  /** worker 干活的项目目录。 */
  directory: string
  /** 旧记录没有协议标记，只读展示，不能作为 ACP 会话恢复。 */
  protocol?: "acp"
  harness?: string
  threadID?: string
  opencodeSession?: string
  workerSessionID?: string
  hostSessionID?: string
  /** 仅存配置摘要和所选模型，执行命令始终从本机已启用档案读取。 */
  settings?: { model: string; profileDigest?: string }
  effective?: Record<string, string>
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
  turn?: number
  event?: number
  supervisorSession: string
  question: string
  status: QuestionStatus
  answer?: string
  error?: string
  createdAt: number
  updatedAt: number
  turns: Turn[]
}

interface Stamped {
  id: string
  createdAt: number
  updatedAt: number
}

const COLLECTIONS = {
  tasks: { prefix: "t_", pattern: /^t_[0-9a-f]{8}$/ },
  workers: { prefix: "w_", pattern: /^w_[0-9a-f]{8}$/ },
  questions: { prefix: "q_", pattern: /^q_[0-9a-f]{8}$/ },
} as const

type Collection = keyof typeof COLLECTIONS

function recordPath(collection: Collection, id: string): string {
  const { pattern } = COLLECTIONS[collection]
  if (!pattern.test(id)) throw new SafeError("记录 ID 不合法")
  return join(home(), collection, `${id}.json`)
}

function newID(collection: Collection): string {
  return `${COLLECTIONS[collection].prefix}${randomBytes(4).toString("hex")}`
}

async function loadRecord<T>(collection: Collection, id: string): Promise<T | undefined> {
  return readRecord<T>(recordPath(collection, id))
}

function serialize(record: Stamped, updatedAt = Date.now()): string {
  record.updatedAt = updatedAt
  return JSON.stringify(record, null, 2) + "\n"
}

async function listRecords<T extends Stamped>(collection: Collection): Promise<T[]> {
  const records = await readRecords<T>(join(home(), collection))
  return records.sort((a, b) => b.updatedAt - a.updatedAt)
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
  const lockPath = path + (collection === "workers" ? ".dispatch" : ".lock")
  return withFileLock(
    lockPath,
    {
      retries: collection === "workers" ? 0 : 50,
      retryDelayMs: 20,
      busyError: () =>
        new SafeError(
          collection === "workers"
            ? `力工 ${id} 的记录正在派活或写回，请用 worker_status 核对；残留锁须核实原进程后处理`
            : `${collection === "tasks" ? "任务" : "询问"} ${id} 的记录正在更新，请稍后重试；残留锁须核对原进程后处理`,
        ),
    },
    () => update(path),
  )
}

async function writeLockedRecord(
  collection: Collection,
  path: string,
  record: Task | Question | Worker,
): Promise<void> {
  // 力工固定临时路径在短锁内排他创建，已有文件或目录一律保留，避免覆盖旧进程的残留。
  const tmp = collection === "workers" ? `${path}.tmp` : `${path}.${randomBytes(8).toString("hex")}.tmp`
  await writeRecord(path, {
    temporaryPath: tmp,
    serialize: () => {
      const updatedAt = "sessionID" in record ? Math.max(Date.now(), record.updatedAt + 1) : Date.now()
      return serialize(record, updatedAt)
    },
    // Windows 下轮询读取可能短暂占用目标文件，非任务记录只重试一次替换。
    renameRetryDelay: (error) =>
      collection !== "tasks" && process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM"
        ? 10
        : undefined,
  })
}

/** 仅创建新任务，已有记录不能被初始快照覆盖。 */
export async function createTask(task: Task): Promise<Task> {
  return withRecordLock("tasks", task.id, async (path) => {
    if (await loadTask(task.id)) throw new SafeError(`任务已存在：${task.id}`)
    await writeLockedRecord("tasks", path, task)
    return task
  })
}

/** 锁内读取最新任务并局部修改；回调不得执行异步操作，返回 false 表示不写入。 */
export async function updateTask(id: string, update: (task: Task) => void | boolean): Promise<Task> {
  return withRecordLock("tasks", id, async (path) => {
    const task = await loadTask(id)
    if (!task) throw new SafeError(`没有这个任务：${id}`)
    if (update(task) !== false) await writeLockedRecord("tasks", path, task)
    return task
  })
}

export function lastSupervisorIndex(task: Task): number {
  return task.turns.findLastIndex((turn) => turn.role === "supervisor")
}

export function requireInput(task: Task): void {
  if (!task.turns[lastSupervisorIndex(task)]?.inputID)
    throw new SafeError(`任务 ${task.id} 缺少原生输入 ID，仅可查询；请核实原会话后另建任务`)
}

/** 只保留本轮有效登记。旧 waitingSince 不标识调用，不能用于抑制唤醒。 */
function activeWaits(task: Task): TaskWait[] {
  const turn = lastSupervisorIndex(task)
  const now = Date.now()
  return (task.waits ?? []).filter(
    (wait) => wait.turn === turn && wait.expiresAt > now && wait.expiresAt <= now + 3600000,
  )
}

export function registerWait(task: Task, id: string, expiresAt: number): void {
  task.waits = [
    ...activeWaits(task),
    { id, turn: lastSupervisorIndex(task), nextEvent: (task.event ?? 0) + 1, expiresAt },
  ]
}

export function removeWait(task: Task, id: string): boolean {
  const remaining = activeWaits(task).filter((wait) => wait.id !== id)
  if (remaining.length === (task.waits?.length ?? 0)) return false
  task.waits = remaining.length ? remaining : undefined
  return true
}

/** 每个等待最多接收一个事件；前一个事件尚未取走时，后续事件仍需尝试唤醒。 */
function hasReceiver(task: Task): boolean {
  return activeWaits(task).some((wait) => wait.nextEvent === task.event)
}

export function appendReply(task: Task, text: string, replySource: "report" | "native"): boolean {
  requireInput(task)
  task.event = (task.event ?? 0) + 1
  task.turns.push({ role: "host", text, at: Date.now(), event: task.event, replySource })
  task.status = "replied"
  return hasReceiver(task)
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
  if (worker.protocol !== "acp") return "旧 SDK/HTTP 力工记录仅可查询；请核实原执行后用 v2 ACP 档案新建力工"
  const sessionID = worker.workerSessionID
  if (typeof sessionID !== "string" || !sessionID.trim())
    return "力工缺少原生会话 ID，不能安全续派；请先核实原会话与已有执行结果，再新建力工"
  if (!worker.harness || !worker.settings?.profileDigest || !worker.effective)
    return "缺少 ACP 档案或实际会话设置，不能安全续派；请核实后另建力工"
  return undefined
}

/** 新建时拒绝覆盖已有 ID，避免绕过旧轮次的续派限制。 */
export async function createWorker(worker: Worker): Promise<void> {
  await withRecordLock("workers", worker.id, async (path) => {
    if (await loadWorker(worker.id)) throw new SafeError(`力工已存在：${worker.id}`)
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
      previous.protocol !== "acp" ||
      worker.protocol !== "acp" ||
      previous.status !== "running" ||
      previous.turns.findLastIndex((turn) => turn.role === "host") !== index ||
      !expected ||
      actual?.role !== "host" ||
      actual.at !== expected.at ||
      actual.text !== expected.text
    )
      throw new SafeError(`力工 ${worker.id} 的轮次已变化，拒绝写回，请用 worker_status 核对`)
    await writeLockedRecord("workers", path, worker)
  })
}

/** 续派时跨进程互斥，持锁核对轮次，避免两次读取同一终态后重复执行。 */
export async function claimWorkerTurn(worker: Worker): Promise<void> {
  await withRecordLock("workers", worker.id, async (path) => {
    const previous = await loadWorker(worker.id)
    if (!previous) throw new SafeError(`没有这个力工：${worker.id}`)
    const blocker = workerResumeBlocker(previous)
    if (blocker) throw new SafeError(blocker)
    if (
      previous.turns.length !== worker.turns.length - 1 ||
      previous.directory !== worker.directory ||
      previous.harness !== worker.harness ||
      previous.workerSessionID !== worker.workerSessionID ||
      !isDeepStrictEqual(previous.settings, worker.settings) ||
      !isDeepStrictEqual(previous.effective, worker.effective)
    )
      throw new SafeError(`力工 ${worker.id} 的轮次已变化，请用 worker_status 核对`)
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
    if (await loadQuestion(question.id)) throw new SafeError(`询问已存在：${question.id}`)
    await writeLockedRecord("questions", path, question)
    return question
  })
}

/** 锁顺序固定为任务、询问。先保留序号，写询问失败最多留下空号，后续事件不会重用。 */
export async function createTaskQuestion(found: Task, text: string): Promise<{ question: Question; waiting: boolean }> {
  return withRecordLock("tasks", found.id, async (path) => {
    const task = await loadTask(found.id)
    if (
      !task ||
      !task.supervisorSession ||
      task.supervisorSession !== found.supervisorSession ||
      lastSupervisorIndex(task) !== lastSupervisorIndex(found)
    )
      throw new SafeError("任务或门户会话已变化，请核对后再提问")
    requireInput(task)
    const question = newQuestion(task.id, task.supervisorSession, text)
    question.turn = lastSupervisorIndex(task)
    task.event = (task.event ?? 0) + 1
    question.event = task.event
    await writeLockedRecord("tasks", path, task)
    await createQuestion(question)
    return { question, waiting: hasReceiver(task) }
  })
}

/** 锁内读取最新询问并局部修改；回调不得执行异步操作，返回 false 表示不写入。 */
export async function updateQuestion(id: string, update: (question: Question) => void | boolean): Promise<Question> {
  return withRecordLock("questions", id, async (path) => {
    const question = await loadQuestion(id)
    if (!question) throw new SafeError(`没有这个询问：${id}`)
    if (question.status === "waiting") {
      const task = await loadTask(question.taskID)
      if (!task) throw new SafeError("询问所属任务不存在，不能提交答复")
      requireInput(task)
    }
    if (update(question) !== false) await writeLockedRecord("questions", path, question)
    return question
  })
}
