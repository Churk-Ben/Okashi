/** 入口装配各角色的 v1 配置，严格校验总配置并共享同一个读取缓存。 */

import { z } from "zod"
import { hostSchema, isModelRef } from "../host/config.js"
import { createConfigLoader } from "../infra/config-file.js"
import { supervisorSchema } from "../supervisor/config.js"
import { createWorkerSchema } from "../worker/config.js"

const configSchema = z.strictObject({
  version: z.literal(1).default(1),
  supervisor_agent: supervisorSchema,
  host_agent: hostSchema,
  worker_agent: createWorkerSchema(isModelRef),
})

export type Config = z.infer<typeof configSchema>

export const loadConfig = createConfigLoader(configSchema)
