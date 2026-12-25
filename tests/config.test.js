import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadConfig } from "../dist/entrypoints/config.js"
import { parseModelRef } from "../dist/host/config.js"
import { SafeError, safeMessage } from "../dist/infra/safety.js"
import { composePrompt } from "../dist/infra/validation.js"

async function fixture(t, filename = "config.toml") {
  const home = await mkdtemp(join(tmpdir(), "okashi-config-"))
  const path = join(home, filename)
  const previous = { OKASHI_HOME: process.env.OKASHI_HOME, OKASHI_CONFIG: process.env.OKASHI_CONFIG }
  process.env.OKASHI_HOME = home
  delete process.env.OKASHI_CONFIG
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(home, { recursive: true, force: true })
  })
  let modifiedAt = 1_700_000_000
  return async (text) => {
    await writeFile(path, text)
    // 固定递增的修改时间，让同一路径重读不依赖文件系统时钟精度。
    await utimes(path, modifiedAt, modifiedAt++)
    process.env.OKASHI_CONFIG = path
    return path
  }
}

test("缺省保留 v1 查询默认值，v2 示例与角色默认值一致", async (t) => {
  const configFile = await fixture(t)
  const config = await loadConfig()
  assert.equal(config.version, 1)
  assert.equal(config.supervisor_agent.label, "门户")
  assert.equal(config.supervisor_agent.ask_wait_seconds, undefined)
  assert.equal(config.host_agent.reply_wait_seconds, undefined)
  assert.equal(config.worker_agent.dispatch_wait_seconds, undefined)
  assert.equal(config.supervisor_agent.wait_seconds, 60)
  assert.equal(config.host_agent.wait_seconds, 60)
  assert.equal(config.worker_agent.wait_seconds, 60)
  assert.equal(config.worker_agent.backend, "codex")
  assert.equal("agents" in config.worker_agent, false)
  assert.deepEqual(config.worker_agent.opencode, { enabled: false, agent: "", model: "" })
  assert.equal(config.worker_agent.codex.sandbox_mode, "workspace-write")
  assert.equal(config.worker_agent.codex.approval_policy, "never")
  assert.equal(config.worker_agent.codex.skip_git_repo_check, true)
  assert.equal(config.worker_agent.turn_timeout_seconds, 0)
  assert.equal(composePrompt("", "原话"), "原话")
  assert.equal(composePrompt(" 提示 ", "原话"), "提示\n\n原话")

  await configFile(await readFile(new URL("../config.example.toml", import.meta.url), "utf8"))
  const example = await loadConfig()
  assert.equal(example.version, 2)
  assert.deepEqual(example.supervisor_agent, config.supervisor_agent)
  assert.deepEqual(example.host_agent, config.host_agent)
  assert.deepEqual(example.worker_agent, {
    backend: "local",
    agents: {
      local: {
        command: "/absolute/path/to/preinstalled-acp-agent",
        args: [],
        enabled: true,
        model: "MODEL_ID",
        options: { mode: "MODE_ID" },
      },
    },
    label: config.worker_agent.label,
    initial_prompt: config.worker_agent.initial_prompt,
    wait_seconds: config.worker_agent.wait_seconds,
    max_wait_seconds: config.worker_agent.max_wait_seconds,
    turn_timeout_seconds: config.worker_agent.turn_timeout_seconds,
  })
})

test("v1 部分配置保留旧约束，同路径重读 v2 保留不透明模型和选项", async (t) => {
  const configFile = await fixture(t)
  await configFile(`
version = 1

[worker_agent.codex]
sandbox_mode = "read-only"
model = "gpt-5-codex"

[supervisor_agent]
ask_wait_seconds = 45
wait_seconds = 12

[host_agent]
label = "宿主"
reply_wait_seconds = 35
initial_prompt = "自定义宿主提示"

[host_agent.opencode]
model = "provider/model#legacy#variant"

[worker_agent]
backend = "opencode"
dispatch_wait_seconds = 20
wait_seconds = 15
initial_prompt = ""

[worker_agent.opencode]
agent = "worker-agent"
model = "provider/team/model#fast"
`)
  const legacy = await loadConfig()
  assert.equal(legacy.worker_agent.codex.sandbox_mode, "read-only")
  assert.equal(legacy.worker_agent.codex.model, "gpt-5-codex")
  assert.equal(legacy.worker_agent.codex.approval_policy, "never")
  assert.equal(legacy.host_agent.label, "宿主")
  assert.equal(legacy.supervisor_agent.ask_wait_seconds, undefined)
  assert.equal(legacy.supervisor_agent.wait_seconds, 12)
  assert.equal(legacy.host_agent.reply_wait_seconds, undefined)
  assert.equal(legacy.host_agent.wait_seconds, 60)
  assert.equal(legacy.host_agent.initial_prompt, "自定义宿主提示")
  assert.equal(legacy.worker_agent.dispatch_wait_seconds, undefined)
  assert.equal(legacy.worker_agent.wait_seconds, 15)
  assert.equal(legacy.worker_agent.initial_prompt, "")
  assert.equal(legacy.worker_agent.backend, "opencode")
  assert.equal("agents" in legacy.worker_agent, false)
  assert.deepEqual(legacy.worker_agent.opencode, {
    enabled: false,
    agent: "worker-agent",
    model: "provider/team/model#fast",
  })
  assert.deepEqual(parseModelRef(legacy.worker_agent.opencode.model), {
    providerID: "provider",
    id: "team/model",
    variant: "fast",
  })
  assert.deepEqual(legacy.host_agent.opencode, { agent: "", model: "provider/model#legacy#variant" })

  await configFile(`
version = 2
[worker_agent]
backend = "fake"
initial_prompt = ""
wait_seconds = 15
[worker_agent.agents.fake]
command = "local-agent"
enabled = true
model = "  provider/model#opaque value  "
[worker_agent.agents.fake.options]
mode = "  native mode/#value  "
[worker_agent.agents.disabled]
command = "other-agent"
`)
  const config = await loadConfig()
  assert.equal(config.version, 2)
  assert.equal(config.worker_agent.backend, "fake")
  assert.equal(config.worker_agent.initial_prompt, "")
  assert.equal(config.worker_agent.wait_seconds, 15)
  assert.equal(config.worker_agent.max_wait_seconds, 300)
  assert.equal("codex" in config.worker_agent, false)
  assert.equal("opencode" in config.worker_agent, false)
  assert.deepEqual(config.worker_agent.agents, {
    fake: {
      command: "local-agent",
      args: [],
      enabled: true,
      model: "  provider/model#opaque value  ",
      options: { mode: "  native mode/#value  " },
    },
    disabled: { command: "other-agent", args: [], enabled: false, model: "", options: {} },
  })
})

test("严格拒绝非法配置，错误仅携带安全分类和位置", async (t) => {
  const configFile = await fixture(t, "PRIVATE_CONFIG_PATH.toml")
  function assertSafeFailure(error, path) {
    assert.ok(error instanceof SafeError)
    const diagnostic = [error.message, String(error), safeMessage(error)].join("\n")
    assert.equal(diagnostic.includes(path), false)
    assert.equal(diagnostic.includes("PRIVATE_"), false)
  }
  const valid = `version = 2
[worker_agent]
backend = "fake"
[worker_agent.agents.fake]
command = "local-agent"
enabled = true
`
  const invalid = [
    '[worker_agent]\nbackend = "unknown"\n',
    '[worker_agent.opencode]\nmodel = "provider/model#fast#other"\n',
    '[worker_agent.codex]\nsandbox_mode = "yolo"\n',
    '[host_agent]\nreply_wait_seconds = "soon"\n',
    "[host_agent]\ntypo_field = 1\n",
    '[worker_agent.agents.fake]\ncommand = "local-agent"\n',
    "version = 3\n",
    "version = 2\n",
    'version = 2\n[worker_agent]\nbackend = "fake"\n',
    valid.replace('backend = "fake"', ""),
    valid.replace('backend = "fake"', 'backend = " "'),
    valid.replace('backend = "fake"', 'backend = "missing"'),
    valid.replace("enabled = true", ""),
    valid.replace('command = "local-agent"', 'command = " "'),
    `${valid}args = "--stdio"\n`,
    `${valid}env = { EXAMPLE = "value" }\n`,
    `${valid}sandbox_mode = "read-only"\n`,
    `${valid}[worker_agent.agents.fake.options]\nmodel = "wrong-field"\n`,
    `${valid}[worker_agent.agents.fake.options]\ntoken = "credential-placeholder"\n`,
    `${valid}[worker_agent.agents.fake.options]\nmode = 1\n`,
    valid.replace('command = "local-agent"', 'command = "npx"'),
    `${valid.replace('command = "local-agent"', 'command = "pnpm"')}args = ["dlx", "agent"]\n`,
    `PRIVATE_UNKNOWN_KEY = "PRIVATE_CONFIG_VALUE"\n${valid}`,
    valid.replaceAll("fake", "PRIVATE_PROFILE_KEY").replace('"local-agent"', '["PRIVATE_CONFIG_VALUE"]'),
  ]
  for (const text of invalid) {
    const path = await configFile(text)
    await assert.rejects(loadConfig, (error) => {
      assertSafeFailure(error, path)
      const positions = error.message.match(/\d+/g)?.map(Number)
      assert.ok(positions?.length)
      assert.ok(positions.every((position) => Number.isSafeInteger(position) && position > 0))
      return true
    })
  }

  const syntaxPath = await configFile(
    'PRIVATE_BEFORE = "PRIVATE_SECRET_BEFORE"\n@\nPRIVATE_AFTER = "PRIVATE_SECRET_AFTER"\n',
  )
  await assert.rejects(loadConfig, (error) => {
    assertSafeFailure(error, syntaxPath)
    assert.deepEqual(error.message.match(/\d+/g)?.map(Number), [2, 1])
    return true
  })

  const unreadablePath = await configFile(valid)
  await rm(unreadablePath)
  await mkdir(unreadablePath)
  await assert.rejects(loadConfig, (error) => {
    assertSafeFailure(error, unreadablePath)
    return true
  })
})
