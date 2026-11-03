import { afterEach, expect, test } from "bun:test"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createRunVerificationTool } from "../../src/tools/run-verification.ts"
import { createWorkspacePolicy } from "../../src/workspace/policy.ts"

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

async function fixture(root: string, output: string): Promise<{ readonly command: string; readonly argsFile: string; readonly cwdFile: string }> {
  const command = join(root, "fake-verification")
  const argsFile = join(root, "args.txt")
  const cwdFile = join(root, "cwd.txt")
  const outputFile = join(root, "output.txt")
  await writeFile(outputFile, output)
  await writeFile(command, `#!/bin/sh\nprintf '%s\\n' "$@" > ${quote(argsFile)}\nprintf '%s\\n' "$PWD" > ${quote(cwdFile)}\ncat ${quote(outputFile)}\n`)
  await chmod(command, 0o755)
  return { command, argsFile, cwdFile }
}

async function tempRoot(prefix = "runrail-verification-tool-"): Promise<string> {
  const root = await mkdtemp(join("/tmp", prefix))
  roots.push(root)
  return root
}

const context = (cwd: string) => ({ cwd, signal: new AbortController().signal })

test("the verification tool requires approval and runs its configured gate in the authorized workspace", async () => {
  const root = await tempRoot()
  const policy = await createWorkspacePolicy(root)
  const { command, argsFile, cwdFile } = await fixture(root, `${JSON.stringify({ ok: true, diagnostics: [] })}\n`)
  const tool = createRunVerificationTool(policy, { command, verification: "assure" })

  expect(tool).toMatchObject({ name: "run_verification", capabilities: ["process"], requiresApproval: true })
  const result = await tool.execute(undefined, context("/not-the-workspace")) as { ok: boolean; status: number; report: unknown }
  expect(result).toMatchObject({ ok: true, status: 0, report: { ok: true, diagnostics: [] } })
  expect((await readFile(argsFile, "utf8")).trim().split("\n")).toEqual(["assure", "--json"])
  expect((await readFile(cwdFile, "utf8")).trim()).toBe(policy.root)
})

test("a test gate selects the test subcommand, and malformed or unknown names fail before execution", async () => {
  const root = await tempRoot()
  const policy = await createWorkspacePolicy(root)
  const { command, argsFile } = await fixture(root, "passed\n")
  const tool = createRunVerificationTool(policy, { command })
  const result = await tool.execute({ name: "test" }, context(root)) as { ok: boolean; status: number; output: string }
  expect(result).toMatchObject({ ok: true, status: 0, output: "passed\n" })
  expect((await readFile(argsFile, "utf8")).trim().split("\n")).toEqual(["test"])

  await rm(argsFile, { force: true })
  for (const input of [null, "check", {}, { name: 1 }, { name: "review" }]) {
    await expect(tool.execute(input, context(root))).rejects.toThrow()
  }
  await expect(readFile(argsFile, "utf8")).rejects.toThrow()
})

test("verification output is bounded to 64 KiB", async () => {
  const root = await tempRoot()
  const policy = await createWorkspacePolicy(root)
  const { command } = await fixture(root, "x".repeat(256 * 1024))
  const tool = createRunVerificationTool(policy, { command })
  const result = await tool.execute(undefined, context(root)) as { output: string }
  expect(result.output).toHaveLength(64 * 1024)
})
