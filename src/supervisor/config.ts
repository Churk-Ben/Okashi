/** 门户配置：Miyu 后端、父会话和等待选项。 */

import { z } from "zod"
import { label, seconds, wait } from "../infra/validation.js"

// 旧投递等待项只按原范围校验，解析后丢弃。等待时长由等待工具配置。
export const supervisorSchema = z
  .strictObject({
    backend: z.literal("miyu").default("miyu"),
    label: label("门户"),
    session: z.literal("caller").default("caller"),
    ask_wait_seconds: seconds.optional(),
    wait_seconds: wait(60),
    max_wait_seconds: wait(300),
  })
  .transform(({ ask_wait_seconds, ...config }) => config)
  .prefault({})
