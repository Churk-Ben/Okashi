import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadConfig } from "../dist/entrypoints/config.js"
import { parseModelRef } from "../dist/host/config.js"
import { composePrompt } from "../dist/infra/validation.js"

async function configFile(text) {
  const dir = await mkdtemp(join(tmpdir(), "okashi-config-"))
  const path = join(dir, "config.toml")
  await writeFile(path, text)
  process.env.OKASHI_CONFIG = path
  return path
}

test("没有配置文件时只为等待工具提供等待默认值", async () => {
  delete process.env.OKASHI_CONFIG
  const home = await mkdtemp(join(tmpdir(), "okashi-home-"))
  process.env.OKASHI_HOME = home
  try {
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
    assert.deepEqual(config.worker_agent.opencode, { enabled: false, agent: "", model: "" })
    assert.equal(config.worker_agent.codex.sandbox_mode, "workspace-write")
    assert.equal(config.worker_agent.codex.approval_policy, "never")
    assert.equal(config.worker_agent.codex.skip_git_repo_check, true)
    assert.equal(config.worker_agent.turn_timeout_seconds, 0)
    assert.match(config.host_agent.initial_prompt, /宿主（host）/)
    assert.match(config.host_agent.initial_prompt, /门户|supervisor/)
    assert.match(config.host_agent.initial_prompt, /力工|worker/)
    assert.match(config.host_agent.initial_prompt, /拆解任务/)
    assert.match(config.host_agent.initial_prompt, /supervisor_report/)
    assert.match(config.host_agent.initial_prompt, /实现和调查优先派给力工/)
    assert.match(config.host_agent.initial_prompt, /不要一上来/)
    assert.match(config.worker_agent.initial_prompt, /力工（worker/)
    assert.match(config.worker_agent.initial_prompt, /宿主|host/)
    assert.equal(composePrompt("", "原话"), "原话")
    assert.equal(composePrompt(" 提示 ", "原话"), "提示\n\n原话")
    await configFile(await readFile(new URL("../config.example.toml", import.meta.url), "utf8"))
    assert.deepEqual(await loadConfig(), config)
  } finally {
    delete process.env.OKASHI_HOME
    delete process.env.OKASHI_CONFIG
  }
})

test("部分配置补默认值，合法的旧投递等待项不再生效", async () => {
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
  try {
    const config = await loadConfig()
    assert.equal(config.worker_agent.codex.sandbox_mode, "read-only")
    assert.equal(config.worker_agent.codex.model, "gpt-5-codex")
    assert.equal(config.worker_agent.codex.approval_policy, "never")
    assert.equal(config.host_agent.label, "宿主")
    assert.equal(config.supervisor_agent.ask_wait_seconds, undefined)
    assert.equal(config.supervisor_agent.wait_seconds, 12)
    assert.equal(config.host_agent.reply_wait_seconds, undefined)
    assert.equal(config.host_agent.wait_seconds, 60)
    assert.equal(config.host_agent.initial_prompt, "自定义宿主提示")
    assert.equal(config.worker_agent.dispatch_wait_seconds, undefined)
    assert.equal(config.worker_agent.wait_seconds, 15)
    assert.equal(config.worker_agent.initial_prompt, "")
    assert.equal(config.worker_agent.backend, "opencode")
    assert.deepEqual(config.worker_agent.opencode, {
      enabled: false,
      agent: "worker-agent",
      model: "provider/team/model#fast",
    })
    assert.deepEqual(parseModelRef(config.worker_agent.opencode.model), {
      providerID: "provider",
      id: "team/model",
      variant: "fast",
    })
    assert.deepEqual(config.host_agent.opencode, { agent: "", model: "provider/model#legacy#variant" })
  } finally {
    delete process.env.OKASHI_CONFIG
  }
})

test("不认识的键和写错的类型直接报错", async () => {
  await configFile('[worker_agent]\nbackend = "unknown"\n')
  await assert.rejects(loadConfig())
  await configFile('[worker_agent.opencode]\nmodel = "provider/model#fast#other"\n')
  await assert.rejects(loadConfig())
  await configFile(`
[worker_agent.codex]
sandbox_mode = "yolo"
`)
  try {
    await assert.rejects(loadConfig(), /Okashi 配置有问题.*sandbox_mode/)
  } finally {
    delete process.env.OKASHI_CONFIG
  }

  await configFile(`
[host_agent]
reply_wait_seconds = "soon"
`)
  try {
    await assert.rejects(loadConfig(), /Okashi 配置有问题.*reply_wait_seconds/)
  } finally {
    delete process.env.OKASHI_CONFIG
  }

  await configFile(`
[host_agent]
typo_field = 1
`)
  try {
    await assert.rejects(loadConfig(), /Okashi 配置有问题/)
  } finally {
    delete process.env.OKASHI_CONFIG
  }
})
