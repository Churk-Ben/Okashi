/** 门户对外的投递契约：只接收消息内容和目标标识，不暴露客户端或原生配置。 */

export interface SupervisorDelivery {
  deliverReport(input: { sessionID: string; taskID: string; title: string; message: string }): Promise<void>
  deliverQuestion(input: {
    sessionID: string
    taskID: string
    title: string
    questionID: string
    question: string
  }): Promise<void>
}
