/** 装配宿主工具、门户投递和力工执行。 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { createAssignments } from "../host/assignments.js"
import { registerHostTools } from "../host/mcp.js"
import { createNotifyHost } from "../host/notify.js"
import { createQuestions } from "../host/questions.js"
import { createReporter } from "../host/reports.js"
import { codexWorkerProvider } from "../providers/codex.js"
import { opencodeWorkerProvider } from "../providers/opencode.js"
import { supervisorDelivery } from "../supervisor/delivery.js"
import { loadConfig } from "./config.js"

const server = new McpServer({ name: "okashi-host", version: "0.1.0" })
const loadSupervisor = async () => (await loadConfig()).supervisor_agent
const loadWorker = async () => (await loadConfig()).worker_agent
const notify = createNotifyHost(async () => (await loadConfig()).host_agent)

registerHostTools(server, {
  assignments: createAssignments(loadWorker, notify, codexWorkerProvider, opencodeWorkerProvider),
  questions: createQuestions(supervisorDelivery, loadSupervisor),
  reportToSupervisor: createReporter(supervisorDelivery),
  workerLabel: async () => (await loadWorker()).label,
  supervisorLabel: async () => (await loadSupervisor()).label,
})
await server.connect(new StdioServerTransport())
