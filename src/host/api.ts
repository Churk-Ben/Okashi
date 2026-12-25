/** 宿主对外的任务接口与 DTO，不暴露持久化记录、连接或配置。 */

export interface DelegateInput {
  /** 要转给 host 的话：现象、目标、限制、授权范围。 */
  message: string
  /** 新任务时必填：host 在哪个项目目录里干活。 */
  directory?: string
  /** 接着已有的任务说。 */
  task?: string
  /** 新任务的标题；不填就从第一句话里截。 */
  title?: string
  /** 发这条转达的 supervisor 父会话 ID；host 汇报或提问时投回这里。 */
  supervisorSession?: string
}

export interface TaskDTO {
  id: string
  title: string
  directory: string
  sessionID: string
  hasSupervisor: boolean
  /** 本地任务状态；running 只表示本地未结，不确认服务接收或原生执行。 */
  status: "open" | "running" | "replied" | "failed"
  /** 本轮指定输入的提交回执；legacy 表示旧记录没有指定输入 ID，仅供只读查询。 */
  submission: "pending" | "accepted" | "unknown" | "rejected" | "legacy"
  /** 展示回话的来源；缺省时不能推断为明确汇报或原生回话。 */
  replySource?: "report" | "native"
  /** 按指定输入核对的本轮原生执行判定；缺省未核对，与提交回执独立。 */
  execution?: "succeeded" | "failed" | "interrupted" | "unconfirmed"
  updatedAt: number
}

export interface QuestionDTO {
  id: string
  question: string
  answer?: string
}

export interface DelegateResult {
  task: TaskDTO
  reply?: string
  /** host 中途问 supervisor 的小决策；带回去让 supervisor 用 okashi_answer 回答。 */
  question?: QuestionDTO
  stillRunning: boolean
  /** 本轮已读事件的游标；等待超时不推进，供下一次 after 原样使用。 */
  cursor?: string
}

export interface TaskView {
  task: TaskDTO
  lastReply?: string
  lastSupervisor?: string
}

export interface AnswerResult {
  question: QuestionDTO
  /** 本次调用是否成功往 host 会话投了答复 trigger。 */
  triggered: boolean
  /** 同答重试只返回已保存的答复，不能确认此前是否投递成功。 */
  alreadyAnswered?: boolean
  triggerError?: string
}

export interface HostTasks {
  delegate(input: DelegateInput): Promise<DelegateResult>
  recentTasks(limit?: number): Promise<TaskDTO[]>
  viewTask(taskID: string): Promise<TaskView>
  /** 不传 after 时重读本轮未答询问或首条汇报；传入后只取同轮后续事件。 */
  waitTask(taskID: string, waitSeconds?: number, signal?: AbortSignal, after?: string): Promise<DelegateResult>
  answerQuestion(questionID: string, answer: string): Promise<AnswerResult>
}
