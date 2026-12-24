#!/usr/bin/env node
/** okashi 命令行入口：npx @churk_ben/okashi <supervisor-mcp|host-mcp>，按角色选一个 MCP 服务跑（stdio）。 */

const command = process.argv[2]

if (command === "supervisor-mcp") {
  await import("./supervisor-mcp.js")
} else if (command === "host-mcp") {
  await import("./host-mcp.js")
} else {
  console.error("用法：okashi <supervisor-mcp|host-mcp>")
  console.error("  supervisor-mcp  给 supervisor（现在是 Miyu）用的 MCP 服务（stdio）")
  console.error("  host-mcp        给 host（现在是 OpenCode）用的 MCP 服务（stdio）")
  console.error('MCP 客户端里用 command = ["npx", "-y", "@churk_ben/okashi", "supervisor-mcp"] 这样登记。')
  process.exit(command === undefined || command === "-h" || command === "--help" ? 0 : 1)
}
