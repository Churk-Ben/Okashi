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
  status: "open" | "running" | "replied" | "failed"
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
