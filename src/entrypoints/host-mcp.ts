/** 装配宿主工具、门户投递和力工执行。 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { createAssignments } from "../host/assignments.js"
import { registerHostTools } from "../host/mcp.js"
import { createNotifyHost } from "../host/notify.js"
import { createQuestions } from "../host/questions.js"
import { createReporter } from "../host/reports.js"
import { packageVersion } from "../infra/package.js"
import { acpExecutor } from "../worker/acp/client.js"
import { supervisorDelivery } from "../supervisor/delivery.js"
import { loadConfig } from "./config.js"

const server = new McpServer({ name: "okashi-host", version: packageVersion })
const loadSupervisor = async () => (await loadConfig()).supervisor_agent
const loadWorker = async () => (await loadConfig()).worker_agent
const notify = createNotifyHost(async () => (await loadConfig()).host_agent)
const assignments = createAssignments(loadWorker, notify, acpExecutor)

registerHostTools(server, {
  assignments,
  questions: createQuestions(supervisorDelivery, loadSupervisor),
  reportToSupervisor: createReporter(supervisorDelivery),
  workerLabel: async () => (await loadWorker()).label,
  supervisorLabel: async () => (await loadSupervisor()).label,
})
await server.connect(new StdioServerTransport())

// stdio 输入结束时也要通知本进程拥有的 ACP 执行，不触碰其他宿主。
async function shutdown() {
  await Promise.all([assignments.close(), server.close()])
}
process.stdin.once("end", shutdown)
process.once("SIGINT", shutdown)
process.once("SIGTERM", shutdown)
