/** 源码和构建产物都位于包根下两级；MCP 的工作目录可能是用户项目。 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

export const packageRoot = fileURLToPath(new URL("../../", import.meta.url))

const { version } = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"))
if (typeof version !== "string" || !version.trim()) throw new Error("package.json 缺少 version")
export const packageVersion: string = version
