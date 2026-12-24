/** 本地开发钩子：把当前 Git 仓库的 core.hooksPath 指向仓库里的 .githooks。 */

import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"

function git(args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
}

export function installHooks(): string {
  let repo: string
  try {
    repo = git(["rev-parse", "--show-toplevel"])
  } catch {
    throw new Error("当前目录不在 Git 仓库中")
  }
  const hook = path.join(repo, ".githooks", "pre-commit")
  if (!existsSync(hook)) throw new Error(`仓库里缺少 .githooks/pre-commit：${repo}`)
  git(["-C", repo, "config", "core.hooksPath", ".githooks"])
  return `已启用提交前格式化钩子（${path.relative(process.cwd(), hook) || hook}）`
}
