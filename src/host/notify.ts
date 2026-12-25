/** 投递到本轮绑定的宿主会话，使用调用时的服务配置。 */
import type { HostConfig } from "./config.js"
import { HostSession } from "./session.js"

export type NotifyHost = (sessionID: string, text: string) => Promise<void>

export function createNotifyHost(loadHost: () => Promise<HostConfig>): NotifyHost {
  return async (sessionID, text) => {
    const session = await HostSession.connect(await loadHost())
    await session.prompt(sessionID, text)
  }
}
