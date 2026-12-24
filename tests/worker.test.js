import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Codex } from "@openai/codex-sdk"
import { dispatch } from "../dist/core/worker.js"

test("力工初始提示词只在新线程第一轮发送，记录里只保留宿主原话", async () => {
  const originalStart = Codex.prototype.startThread
  const originalResume = Codex.prototype.resumeThread
  const runs = []
  let nextID = 1

  Codex.prototype.startThread = function () {
    const thread = {
      id: null,
      async run(input) {
        runs.push({ thread: "new", input })
        thread.id = `thread_${nextID++}`
        return { finalResponse: `收到：${input}` }
      },
    }
    return thread
  }
  Codex.prototype.resumeThread = function (id) {
    return {
      id,
      async run(input) {
        runs.push({ thread: id, input })
        return { finalResponse: `收到：${input}` }
      },
    }
  }

  const home = await mkdtemp(join(tmpdir(), "okashi-worker-"))
  process.env.OKASHI_HOME = home
  delete process.env.OKASHI_CONFIG
  try {
    const first = await dispatch({ prompt: "先查启动为什么慢。", directory: "E:/fake/project", waitSeconds: 5 })
    assert.equal(runs.length, 1)
    assert.equal(runs[0].thread, "new")
    assert.match(runs[0].input, /力工（worker/)
    assert.match(runs[0].input, /先查启动为什么慢。/)
    assert.equal(first.worker.turns[0].text, "先查启动为什么慢。")
    assert.ok(first.worker.threadID)

    const second = await dispatch({ worker: first.worker.id, prompt: "再修掉重复读取。", waitSeconds: 5 })
    assert.equal(runs.length, 2)
    assert.equal(runs[1].thread, first.worker.threadID)
    assert.equal(runs[1].input, "再修掉重复读取。")
    const hostTurns = second.worker.turns.filter((turn) => turn.role === "host")
    assert.deepEqual(
      hostTurns.map((turn) => turn.text),
      ["先查启动为什么慢。", "再修掉重复读取。"],
    )
  } finally {
    Codex.prototype.startThread = originalStart
    Codex.prototype.resumeThread = originalResume
    delete process.env.OKASHI_HOME
  }
})
