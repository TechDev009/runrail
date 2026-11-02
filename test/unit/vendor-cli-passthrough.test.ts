import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { parseVendorCliInvocation, runCliMain, runVendorCliPassthrough } from "../../src/cli.ts"

describe("vendor CLI passthrough", () => {
  test("keeps native CLI arguments opaque, including help flags", () => {
    expect(parseVendorCliInvocation(["claude", "--help", "--", "two words", "-x"])).toEqual({
      vendor: "claude",
      args: ["--help", "--", "two words", "-x"],
    })
    expect(parseVendorCliInvocation(["run", "--help"])).toBeUndefined()
  })

  test("routes vendor help flags to the installed CLI", async () => {
    const root = await mkdtemp(join(tmpdir(), "runrail-vendor-help-"))
    const output = join(root, "arguments.json")
    const fixture = join(root, "claude")
    const previousCommand = process.env.RUNRAIL_CLAUDE_COMMAND
    const previousExitCode = process.exitCode
    try {
      await writeFile(
        fixture,
        `#!/usr/bin/env bun\nimport { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(output)}, JSON.stringify(process.argv.slice(2)))\n`,
        "utf8",
      )
      await chmod(fixture, 0o700)
      process.env.RUNRAIL_CLAUDE_COMMAND = fixture
      await runCliMain(["claude", "--help", "--version"])
      expect(JSON.parse(await readFile(output, "utf8"))).toEqual(["--help", "--version"])
      expect(process.exitCode).toBe(0)
    } finally {
      if (previousCommand === undefined) delete process.env.RUNRAIL_CLAUDE_COMMAND
      else process.env.RUNRAIL_CLAUDE_COMMAND = previousCommand
      process.exitCode = previousExitCode
      await rm(root, { recursive: true, force: true })
    }
  })

  test("forwards arguments unchanged and returns the child exit code", async () => {
    const root = await mkdtemp(join(tmpdir(), "runrail-vendor-cli-"))
    const output = join(root, "arguments.json")
    const fixture = join(root, "capture.mjs")
    const args = ["--help", "--", "two words", "-leading"]
    try {
      await writeFile(
        fixture,
        `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(output)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }))\n`,
        "utf8",
      )
      const status = await runVendorCliPassthrough("codex", [fixture, ...args], {
        command: process.execPath,
        cwd: root,
      })
      expect(status).toBe(0)
      expect(JSON.parse(await readFile(output, "utf8"))).toEqual({ args, cwd: await realpath(root) })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("returns a non-zero child exit code unchanged", async () => {
    const status = await runVendorCliPassthrough("claude", ["-e", "process.exit(17)"], {
      command: process.execPath,
    })
    expect(status).toBe(17)
  })

  test("rejects invalid executable paths before process launch", async () => {
    await expect(runVendorCliPassthrough("codex", [], { command: "bad\0path" })).rejects.toThrow("executable")
  })

  test("refuses recursive launch through the same vendor namespace", async () => {
    const key = "RUNRAIL_INTERNAL_CLAUDE_PASSTHROUGH"
    const previous = process.env[key]
    process.env[key] = "1"
    try {
      await expect(runVendorCliPassthrough("claude", [], { command: process.execPath })).rejects.toThrow("recursive")
    } finally {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    }
  })
})
