// 发版前校验标签、包版本和 CHANGELOG 发布说明，供本地与 CI 共用。
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tag = process.argv[2] ?? process.env.GITHUB_REF_NAME;

const fail = (message) => {
  console.error(`发布检查失败：${message}`);
  process.exit(1);
};

if (!tag) {
  fail('用法：node scripts/check-release.mjs v<版本>');
}

if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) {
  fail(`标签 ${tag} 不是 vX.Y.Z 格式`);
}

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version;
if (tag !== `v${version}`) {
  fail(`标签 ${tag} 与 package.json 版本 ${version} 不一致`);
}

const notesPath = path.join(root, 'CHANGELOG', 'releases', `${version}.md`);
if (!existsSync(notesPath)) {
  fail(`缺少发布说明 CHANGELOG/releases/${version}.md`);
}

const notes = readFileSync(notesPath, 'utf8');
const lines = notes.split(/\r?\n/);
if (lines[0]?.trim() !== `# ${version}`) {
  fail(`发布说明标题应为 # ${version}`);
}

const changeSection = notes.split(/^## 变更\s*$/m)[1];
if (changeSection === undefined) {
  fail('发布说明缺少「## 变更」一节');
}
if (!/^\s*-\s+\S/m.test(changeSection)) {
  fail('发布说明的「变更」一节没有列出条目');
}

for (const match of notes.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
  const target = match[1].trim().split(/\s+/)[0];
  if (/^(?:https?:|mailto:|#)/i.test(target)) continue;
  const filePart = target.split('#')[0];
  if (!filePart) continue;
  const resolved = path.resolve(path.dirname(notesPath), decodeURIComponent(filePart));
  if (!existsSync(resolved)) {
    fail(`发布说明里的链接目标不存在：${match[1]}`);
  }
}

console.log(`发布检查通过：${tag}，说明文件 CHANGELOG/releases/${version}.md`);
