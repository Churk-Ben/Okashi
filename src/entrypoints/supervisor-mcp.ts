/** 门户 MCP 入口：装配宿主任务接口和门户工具，并连接 stdio。 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { createNotifyHost } from "../host/notify.js"
import { createHostTasks } from "../host/tasks.js"
import { createSupervisorMcp } from "../supervisor/mcp.js"
import { loadConfig } from "./config.js"

const loadHost = async () => (await loadConfig()).host_agent
const notify = createNotifyHost(loadHost)
const tasks = createHostTasks(loadHost, notify)
const server = createSupervisorMcp(tasks, async () => (await loadHost()).label)

await server.connect(new StdioServerTransport())
