import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { startRunrailControlRpcServer } from "../../src/control-server.ts"

const token = "control-bots-token-1234567890abcdef"
const cleanup: (() => Promise<void>)[] = []

setDefaultTimeout(30_000)

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-c", "user.name=Runrail Test", "-c", "user.email=test@runrail.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(`/tmp/${prefix}`)
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function start(botsDir: string) {
  const repo = await tempDir("runrail-bots-repo-")
  git(repo, "init", "-q", "-b", "main")
  await writeFile(join(repo, "README.md"), "# test\n")
  git(repo, "add", "--all")
  git(repo, "commit", "-q", "-m", "first")
  const running = await startRunrailControlRpcServer({
    cwd: repo,
    backend: "native",
    authToken: token,
    loadExtensions: false,
    nativeAccountsDir: await tempDir("runrail-bots-accounts-"),
    model: { complete: () => ({ type: "text", text: "done" }) },
    worktreeRoot: await tempDir("runrail-bots-worktrees-"),
    githubCli: false,
    botsDir,
  })
  cleanup.push(() => running.handle.stop())
  const rpc = async (method: string, params: Readonly<Record<string, unknown>> = {}): Promise<{ readonly status: number; readonly body: any }> => {
    const response = await fetch(`${running.handle.url}/rpc`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    })
    return { status: response.status, body: await response.json() }
  }
  const health = (await (await fetch(`${running.handle.url}/health`, { headers: { authorization: `Bearer ${running.handle.token}` } })).json()) as { capabilityStatus: Record<string, string> }
  return { rpc, health, repo: await realpath(repo) }
}

test("bots control RPCs: templates, save ignores caller root, SOUL.md, project isolation, and run lifecycle", async () => {
  const botsDir = await tempDir("runrail-bots-store-")
  const { rpc, health, repo } = await start(botsDir)
  expect(health.capabilityStatus.bots).toBe("available")

  const templates = (await rpc("bot.templates")).body.result.templates
  expect(templates.map((t: any) => t.id)).toEqual(["issue-triager", "pr-reviewer", "docs-watcher"])

  // Caller-supplied arbitrary root and project must be ignored and forced to the server workspace
  const saved = (
    await rpc("bot.save", {
      bot: {
        id: "triage-bot",
        name: "Triage Bot",
        state: "off",
        where: "checkout",
        readOnly: true,
        trigger: { kind: "manual" },
        role: { route: "native", access: "ask" },
        root: "/etc/evil",
        project: "evil-project",
      },
      soul: "# Triage Bot\nAlways summarize.",
    })
  ).body.result
  expect(saved.bot).toMatchObject({
    id: "triage-bot",
    name: "Triage Bot",
    memoryScope: "bot:triage-bot",
    root: repo,
    state: "off",
    readOnly: true,
  })
  expect(saved.bot.root).not.toBe("/etc/evil")
  expect(saved.bot.project).not.toBe("evil-project")
  expect(saved.soul).toBe("# Triage Bot\nAlways summarize.")

  // Update SOUL.md and enable
  const soulUpdated = (await rpc("bot.soul.set", { id: "triage-bot", soul: "# Updated Soul\nCheck bugs." })).body.result
  expect(soulUpdated.soul).toBe("# Updated Soul\nCheck bugs.")
  expect((await rpc("bot.soul.get", { id: "triage-bot" })).body.result).toEqual({
    id: "triage-bot",
    soul: "# Updated Soul\nCheck bugs.",
  })
  expect((await rpc("bot.enable", { id: "triage-bot", on: true })).body.result.bot.state).toBe("on")

  // Cross-project isolation: another project's engine cannot see or overwrite this project's bot
  const other = await start(botsDir)
  expect((await other.rpc("bot.list")).body.result.bots).toEqual([])
  expect(await other.rpc("bot.get", { id: "triage-bot" })).toMatchObject({ status: 404, body: { error: { code: "CONTROL_BOT_NOT_FOUND" } } })
  expect(
    await other.rpc("bot.save", {
      bot: { id: "triage-bot", name: "Hijack", trigger: { kind: "manual" }, role: { route: "native" } },
    }),
  ).toMatchObject({ status: 409, body: { error: { code: "CONTROL_BOT_EXISTS" } } })

  // Start a manual run, answer the setup turn, verify completion & cleanup
  const started = (await rpc("bot.run.start", { id: "triage-bot", input: "Check open bugs" })).body.result
  expect(started).toMatchObject({ botId: "triage-bot", trigger: "manual", state: "running", memoryScope: "bot:triage-bot" })

  let turn: any
  for (let tries = 0; tries < 200 && turn === undefined; tries += 1) {
    turn = (await rpc("setup.run.list")).body.result.runs.find((run: any) => run.waiting?.kind === "turn")
    if (turn === undefined) await Bun.sleep(20)
  }
  expect(turn).toMatchObject({
    owner: { kind: "bot", runId: started.runId, name: "Triage Bot" },
    waiting: { checkout: true, role: "executor", mode: "plan", access: "ask" },
  })
  expect(turn.waiting.prompt).toContain("# Updated Soul")
  expect(turn.waiting.prompt).toContain("Check open bugs")

  await rpc("setup.run.answer", { runId: turn.runId, stepId: turn.waiting.stepId, ok: true, text: "All triaged." })

  let status: any
  for (let tries = 0; tries < 200; tries += 1) {
    status = (await rpc("bot.run.status", { runId: started.runId })).body.result
    if (status.state === "succeeded") break
    await Bun.sleep(20)
  }
  expect(status.state).toBe("succeeded")
  expect((await rpc("bot.run.list")).body.result.runs.map((r: any) => r.runId)).toEqual([started.runId])

  // Delete cleans up
  expect((await rpc("bot.delete", { id: "triage-bot" })).body.result).toEqual({ deleted: true })
  expect(await rpc("bot.get", { id: "triage-bot" })).toMatchObject({ status: 404 })
})
