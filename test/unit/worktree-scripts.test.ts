import { expect, test } from "bun:test"
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WorktreeScriptError, readWorktreeScripts, runWorktreeScript } from "../../src/worktree/scripts.ts"

async function project(scripts?: unknown): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "runrail-scripts-"))
  if (scripts !== undefined) {
    await mkdir(join(root, ".runrail"))
    await writeFile(join(root, ".runrail", "worktree.json"), typeof scripts === "string" ? scripts : JSON.stringify(scripts))
  }
  return root
}

const worktree = (root: string) => ({ id: "wt-1", path: root, cwd: root, branch: "runrail/fix" })

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof WorktreeScriptError) return error.code
    throw error
  }
  return "none"
}

test("no file is no scripts, and the hash changes with any script's text", async () => {
  const none = await readWorktreeScripts(await project())
  expect(none.scripts).toEqual({})
  const a = await readWorktreeScripts(await project({ setup: "echo a" }))
  const b = await readWorktreeScripts(await project({ setup: "echo b" }))
  const moved = await readWorktreeScripts(await project({ archive: "echo a" }))
  expect(new Set([none.hash, a.hash, b.hash, moved.hash]).size).toBe(4)
  expect((await readWorktreeScripts(await project({ setup: "echo a", extra: "ignored" }))).hash).toBe(a.hash)
})

test("malformed files, non-string or oversized scripts, and links are refused", async () => {
  for (const bad of ["{", "[]", { setup: 1 }, { setup: "  " }, { run: "x".repeat(4_001) }, { archive: "a\0b" }]) {
    expect(await failure(readWorktreeScripts(await project(bad)))).toBe("SCRIPTS_INVALID")
  }
  const root = await project()
  await mkdir(join(root, ".runrail"))
  await writeFile(join(root, "elsewhere.json"), JSON.stringify({ setup: "echo hi" }))
  await symlink(join(root, "elsewhere.json"), join(root, ".runrail", "worktree.json"))
  expect(await failure(readWorktreeScripts(root))).toBe("SCRIPTS_INVALID")
})

test("a script runs only with the approved hash, in the worktree, with the policy environment", async () => {
  process.env.RUNRAIL_TEST_SECRET = "must-not-reach-the-script"
  try {
    const root = await project({ setup: 'printf "%s|%s|%s|%s" "$RUNRAIL_WORKTREE_ID" "$RUNRAIL_BRANCH" "$(pwd -P)" "${RUNRAIL_TEST_SECRET-unset}"' })
    const { hash } = await readWorktreeScripts(root)
    expect(await failure(runWorktreeScript({ kind: "setup", root, worktree: worktree(root), approvedHash: undefined }))).toBe("SCRIPTS_NOT_APPROVED")
    expect(await failure(runWorktreeScript({ kind: "setup", root, worktree: worktree(root), approvedHash: "0".repeat(64) }))).toBe("SCRIPTS_NOT_APPROVED")
    expect(await failure(runWorktreeScript({ kind: "archive", root, worktree: worktree(root), approvedHash: hash }))).toBe("SCRIPTS_NOT_FOUND")
    const ran = await runWorktreeScript({ kind: "setup", root, worktree: worktree(root), approvedHash: hash })
    expect(ran.ok).toBe(true)
    expect(ran.output.split("|").slice(0, 2)).toEqual(["wt-1", "runrail/fix"])
    expect(ran.output.endsWith("|unset")).toBe(true)
    // Editing the file after approval revokes it.
    await writeFile(join(root, ".runrail", "worktree.json"), JSON.stringify({ setup: "echo changed" }))
    expect(await failure(runWorktreeScript({ kind: "setup", root, worktree: worktree(root), approvedHash: hash }))).toBe("SCRIPTS_NOT_APPROVED")
  } finally {
    delete process.env.RUNRAIL_TEST_SECRET
  }
})

test("a failing script reports its exit code and a slow one is stopped at the time limit", async () => {
  const root = await project({ setup: "echo out; echo err >&2; exit 3", archive: "sleep 30" })
  const { hash } = await readWorktreeScripts(root)
  const failed = await runWorktreeScript({ kind: "setup", root, worktree: worktree(root), approvedHash: hash })
  expect(failed).toMatchObject({ ok: false, exitCode: 3, timedOut: false })
  expect(failed.output).toContain("out")
  expect(failed.output).toContain("err")
  const slow = await runWorktreeScript({ kind: "archive", root, worktree: worktree(root), approvedHash: hash, timeoutMs: 1_000 })
  expect(slow.ok).toBe(false)
  expect(slow.timedOut).toBe(true)
  expect(slow.durationMs).toBeLessThan(10_000)
})
