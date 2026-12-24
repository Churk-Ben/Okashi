#!/usr/bin/env node
/** okashi 命令行入口：启动 MCP 服务或运行维护命令。 */

import { Command } from "commander"

const program = new Command()
  .name("okashi")
  .description("连接 Miyu、OpenCode 与 Codex CLI 的命令行入口")
  .helpOption("-h, --help", "显示帮助")
  .helpCommand("help [command]", "显示子命令帮助")

program
  .command("supervisor-mcp")
  .description("给 supervisor（现在是 Miyu）用的 MCP 服务（stdio）")
  .action(async () => {
    await import("./supervisor-mcp.js")
  })

program
  .command("host-mcp")
  .description("给 host（现在是 OpenCode）用的 MCP 服务（stdio）")
  .action(async () => {
    await import("./host-mcp.js")
  })

program
  .command("check-release")
  .description("检查发布标签、包版本和 CHANGELOG 发布说明")
  .argument("[tag]", "发布标签，例如 v0.1.2；不填就读 GITHUB_REF_NAME")
  .action(async (tag: string | undefined) => {
    const { checkRelease } = await import("./commands/check-release.js")
    try {
      console.log(checkRelease(tag ?? process.env.GITHUB_REF_NAME))
    } catch (error) {
      console.error(`发布检查失败：${(error as Error).message}`)
      process.exitCode = 1
    }
  })

if (process.argv.length <= 2) {
  program.outputHelp()
} else {
  await program.parseAsync(process.argv)
}
