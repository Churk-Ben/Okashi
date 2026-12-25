/** Okashi 数据目录，可用 OKASHI_HOME 覆盖默认路径。 */

import { homedir } from "node:os"
import { join } from "node:path"

export function home(): string {
  return process.env.OKASHI_HOME || join(homedir(), ".okashi")
}
