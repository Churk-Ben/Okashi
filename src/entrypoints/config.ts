/** 入口按版本装配严格配置；缺省按 v1 读取，只有 v2 提供 ACP 派活档案。 */

import { z } from "zod"
import { hostSchema, isModelRef } from "../host/config.js"
import { createConfigLoader } from "../infra/config-file.js"
import { supervisorSchema } from "../supervisor/config.js"
import { createLegacyWorkerSchema, workerSchema } from "../worker/config.js"

const legacySchema = z.strictObject({
  version: z.literal(1).default(1),
  supervisor_agent: supervisorSchema,
  host_agent: hostSchema,
  worker_agent: createLegacyWorkerSchema(isModelRef),
})

const acpSchema = z.strictObject({
  version: z.literal(2),
  supervisor_agent: supervisorSchema,
  host_agent: hostSchema,
  worker_agent: workerSchema,
})

const configSchema = z.preprocess(
  (value) => {
    if (value && typeof value === "object" && !Array.isArray(value) && !("version" in value))
      return { ...value, version: 1 }
    return value
  },
  z.discriminatedUnion("version", [legacySchema, acpSchema]),
)

export type Config = z.infer<typeof configSchema>

export const loadConfig = createConfigLoader(configSchema)
