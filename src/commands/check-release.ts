/** 发版前校验标签、包版本和 CHANGELOG 发布说明，供本地与 CI 共用。 */

import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

// 构建后本文件位于 dist/commands/，向上两级是包根目录。
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

/** 校验通过返回说明文字；标签、版本或发布说明不符合约定时抛错。 */
export function checkRelease(tag: string | undefined): string {
  if (!tag) {
    throw new Error("缺少发布标签：用法为 okashi check-release v<版本>，或设置 GITHUB_REF_NAME")
  }
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) {
    throw new Error(`标签 ${tag} 不是 vX.Y.Z 格式`)
  }

  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version?: string }
  const version = pkg.version
  if (!version) throw new Error("package.json 缺少 version")
  if (tag !== `v${version}`) {
    throw new Error(`标签 ${tag} 与 package.json 版本 ${version} 不一致`)
  }

  const notesPath = path.join(root, "CHANGELOG", "releases", `${version}.md`)
  if (!existsSync(notesPath)) {
    throw new Error(`缺少发布说明 CHANGELOG/releases/${version}.md`)
  }

  const notes = readFileSync(notesPath, "utf8")
  const lines = notes.split(/\r?\n/)
  if (lines[0]?.trim() !== `# ${version}`) {
    throw new Error(`发布说明标题应为 # ${version}`)
  }

  const changeSection = notes.split(/^## 变更\s*$/m)[1]
  if (changeSection === undefined) {
    throw new Error("发布说明缺少「## 变更」一节")
  }
  if (!/^\s*-\s+\S/m.test(changeSection)) {
    throw new Error("发布说明的「变更」一节没有列出条目")
  }

  for (const match of notes.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    const target = match[1].trim().split(/\s+/)[0]
    if (/^(?:https?:|mailto:|#)/i.test(target)) continue
    const filePart = target.split("#")[0]
    if (!filePart) continue
    const resolved = path.resolve(path.dirname(notesPath), decodeURIComponent(filePart))
    if (!existsSync(resolved)) {
      throw new Error(`发布说明里的链接目标不存在：${match[1]}`)
    }
  }

  return `发布检查通过：${tag}，说明文件 CHANGELOG/releases/${version}.md`
}
