import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseUiAction, runAgentCliCommand, runAgentCliCommandAsync } from "../../src/cli/agent-cli.ts"

const tempDirs: string[] = []

function makeTempGitRepo(): { repoDir: string; baseDir: string } {
  const root = mkdtempSync(join(tmpdir(), "runrail-agent-cli-"))
  tempDirs.push(root)
  const repoDir = join(root, "repo")
  const baseDir = join(root, "worktrees")
  const run = (args: string[], cwd: string) => {
    const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
    if (proc.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr)}`)
    }
  }
  Bun.spawnSync(["mkdir", "-p", repoDir, baseDir])
  run(["init"], repoDir)
  run(["config", "user.email", "test@example.com"], repoDir)
  run(["config", "user.name", "Test User"], repoDir)
  writeFileSync(join(repoDir, "README.md"), "# test\n", "utf8")
  run(["add", "README.md"], repoDir)
  run(["commit", "-m", "init"], repoDir)
  return { repoDir, baseDir }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("agent-cli P1 (worktrees & ui.action)", () => {
  test("validates allow-listed ui.action envelopes and rejects invalid types", () => {
    const openFile = runAgentCliCommand({
      command: "ui.action",
      input: { type: "open_file", path: "src/index.ts", line: 42 },
    })
    expect(openFile.ok).toBe(true)
    expect(openFile.data).toEqual({
      action: { type: "open_file", path: "src/index.ts", line: 42 },
      dispatched: false,
      protocol: "runrail.ui-action.v1",
    })

    expect(parseUiAction({ type: "switch_tab", tab: "files" })).toEqual({ type: "switch_tab", tab: "files" })
    expect(parseUiAction({ type: "toast", level: "info", message: "hello" })).toEqual({
      type: "toast",
      level: "info",
      message: "hello",
    })

    const bad = runAgentCliCommand({
      command: "ui.action",
      input: { type: "eval_js", code: "alert(1)" },
    })
    expect(bad.ok).toBe(false)
    expect(bad.error?.code).toBe("UI_ACTION_INVALID")
  })

  test("refuses sync call to worktree commands", () => {
    const res = runAgentCliCommand({ command: "worktree.list", input: { cwd: "." } })
    expect(res.ok).toBe(false)
    expect(res.error?.code).toBe("ASYNC_REQUIRED")
  })

  test("enforces confirm: true on worktree.create and worktree.remove", async () => {
    const { repoDir, baseDir } = makeTempGitRepo()
    const createDenied = await runAgentCliCommandAsync({
      command: "worktree.create",
      input: { cwd: repoDir, baseDir, id: "wt-1" },
    })
    expect(createDenied.ok).toBe(false)
    expect(createDenied.error?.code).toBe("CONFIRM_REQUIRED")

    const removeDenied = await runAgentCliCommandAsync({
      command: "worktree.remove",
      input: { cwd: repoDir, baseDir, id: "wt-1" },
    })
    expect(removeDenied.ok).toBe(false)
    expect(removeDenied.error?.code).toBe("CONFIRM_REQUIRED")
  })

  test("creates, lists, and removes a real git worktree when confirmed", async () => {
    const { repoDir, baseDir } = makeTempGitRepo()
    const created = await runAgentCliCommandAsync({
      command: "worktree.create",
      input: { cwd: repoDir, baseDir, id: "wt-p1", branch: "feat/p1-cli", confirm: true },
    })
    expect(created.ok).toBe(true)

    const listed = await runAgentCliCommandAsync({
      command: "worktree.list",
      input: { cwd: repoDir, baseDir },
    })
    expect(listed.ok).toBe(true)
    const items = (listed.data as { worktrees: readonly { id: string; branch?: string }[] }).worktrees
    expect(items.length).toBe(1)
    expect(items[0]?.id).toBe("wt-p1")
    expect(items[0]?.branch).toBe("feat/p1-cli")

    const removed = await runAgentCliCommandAsync({
      command: "worktree.remove",
      input: { cwd: repoDir, baseDir, id: "wt-p1", deleteBranch: true, confirm: true },
    })
    expect(removed.ok).toBe(true)
    expect((removed.data as { removed: boolean }).removed).toBe(true)
  })
})
