import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  condenseWithPith,
  isPithEnabled,
  pithChildEnvironment,
  resolvePithBinary,
} from "../../src/tools/pith-condenser.ts"

const TEST_PITH = process.env.RUNRAIL_PITH_TEST_BIN?.trim() ?? ""

describe("pith-condenser", () => {
  test("respects RUNRAIL_PITH opt-out, validates RUNRAIL_PITH_BIN, and strips secrets from child env", () => {
    expect(isPithEnabled({})).toBe(true)
    expect(isPithEnabled({ RUNRAIL_PITH: "0" })).toBe(false)
    expect(isPithEnabled({ RUNRAIL_PITH: "false" })).toBe(false)
    expect(isPithEnabled({ RUNRAIL_PITH: "off" })).toBe(false)
    expect(resolvePithBinary({})).toBe("pith")
    expect(resolvePithBinary({ RUNRAIL_PITH_BIN: "/custom/pith" })).toBe("/custom/pith")
    expect(resolvePithBinary({ RUNRAIL_PITH_BIN: "-evil" })).toBe("pith")
    expect(resolvePithBinary({ RUNRAIL_PITH_BIN: "pith --bad" })).toBe("pith")

    const childEnv = pithChildEnvironment({
      PATH: "/usr/bin",
      TMPDIR: "/tmp",
      PITH_SPILL_DIR: "/tmp/spill",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      OPENAI_API_KEY: "sk-openai-secret",
    })
    expect(childEnv.PATH).toBe("/usr/bin")
    expect(childEnv.PITH_SPILL_DIR).toBe("/tmp/spill")
    expect(childEnv.ANTHROPIC_API_KEY).toBeUndefined()
    expect(childEnv.OPENAI_API_KEY).toBeUndefined()
  })

  test("skips spawning for small outputs and when disabled", async () => {
    const small = await condenseWithPith({ text: "ok\n", budgetBytes: 4096, binary: "/nonexistent/pith" })
    expect(small).toBeNull()

    const disabled = await condenseWithPith({
      text: "x".repeat(2048),
      budgetBytes: 512,
      binary: TEST_PITH || "pith",
      env: { RUNRAIL_PITH: "0" },
    })
    expect(disabled).toBeNull()
  })

  test("returns null gracefully when pith binary is missing", async () => {
    const result = await condenseWithPith({
      text: "line\n".repeat(400),
      budgetBytes: 1024,
      binary: "/definitely-missing-pith-binary",
    })
    expect(result).toBeNull()
  })

  test.skipIf(TEST_PITH === "")("condenses cargo test output end-to-end with the configured pith binary", async () => {
    const spillDir = mkdtempSync(join(tmpdir(), "runrail-pith-test-"))
    try {
      const passing = Array.from({ length: 60 }, (_, i) => `test suite::pass_${i} ... ok`).join("\n")
      const raw = [
        "   Compiling demo v0.1.0",
        "running 61 tests",
        passing,
        "test suite::boom ... FAILED",
        "failures:",
        "---- suite::boom stdout ----",
        "assertion failed: false",
        "test result: FAILED. 60 passed; 1 failed; 0 ignored",
        "",
      ].join("\n")

      const result = await condenseWithPith({
        text: raw,
        commandHint: "cargo test",
        budgetBytes: 2048,
        binary: TEST_PITH,
        env: { ...process.env, PITH_SPILL_DIR: spillDir },
      })

      expect(result).not.toBeNull()
      expect(result?.kind).toBe("cargo-test")
      expect(result?.condensed).toBe(true)
      expect(result?.artifactId).toMatch(/^[0-9a-f]{64}$/)
      expect(result?.outputBytes).toBeLessThan(result?.originalBytes ?? 0)
      expect(result?.text).toContain("suite::boom")
      expect(result?.text).toContain("assertion failed: false")
      expect(result?.text).not.toContain("pass_30 ... ok")
    } finally {
      rmSync(spillDir, { recursive: true, force: true })
    }
  })
})
