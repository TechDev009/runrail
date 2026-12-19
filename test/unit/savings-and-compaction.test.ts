import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { NativeMessage } from "@nifrajs/coding-agent"
import { BehaviorConfigError, loadBehaviorConfigFile } from "../../src/behavior/config.ts"
import { compactHistoryMessages } from "../../src/providers/tool-history.ts"
import { EMPTY_TOKEN_SAVINGS, TokenSavingsTracker } from "../../src/runtime/savings.ts"

describe("TokenSavingsTracker", () => {
  test("accumulates valid savings, ignores non-positive/NaN deltas, and returns frozen snapshots", () => {
    const tracker = new TokenSavingsTracker()
    expect(tracker.snapshot()).toEqual(EMPTY_TOKEN_SAVINGS)

    tracker.recordPith(10_000, 1_500)
    tracker.recordPith(500, 600) // negative delta ignored
    tracker.recordReadDedup(2_048)
    tracker.recordReadDedup(Number.NaN)
    tracker.recordMasked(4_000)
    tracker.recordCompacted(6, 3_000)
    tracker.recordDeferredSchemaSavings(1_200)
    tracker.recordEffortStepDown()
    tracker.recordTierDowngrade()

    const snap = tracker.snapshot()
    expect(Object.isFrozen(snap)).toBe(true)
    expect(snap).toEqual({
      pithCondensations: 1,
      pithSavedBytes: 8_500,
      readDedupHits: 1,
      readDedupSavedChars: 2_048,
      maskedChars: 7_000,
      compactedMessages: 6,
      deferredSchemaSavedChars: 1_200,
      effortStepDowns: 1,
      tierDowngrades: 1,
    })

    tracker.reset()
    expect(tracker.snapshot()).toEqual(EMPTY_TOKEN_SAVINGS)
  })
})

describe("compactHistoryMessages", () => {
  test("returns input unchanged when below minMessages or when checkpoint would inflate", () => {
    const short: NativeMessage[] = [
      { role: "user", text: "hi" },
      { role: "assistant", text: "hello" },
    ]
    expect(compactHistoryMessages(short, 2).compactedCount).toBe(0)
    expect(compactHistoryMessages(short, 2).messages).toBe(short)

    const tinyFour: NativeMessage[] = [
      { role: "user", text: "ok" },
      { role: "assistant", text: "ok" },
      { role: "user", text: "ok" },
      { role: "assistant", text: "ok" },
    ]
    expect(compactHistoryMessages(tinyFour, 4).compactedCount).toBe(0)
  })

  test("extracts key signals, preserves multiple artifact IDs, and bounds checkpoint length", () => {
    const id1 = "a".repeat(64)
    const id2 = "b".repeat(64)
    const filler = "x".repeat(400)
    const messages: NativeMessage[] = [
      { role: "user", text: `Please check src/auth/session.ts for the login error.\n${filler}` },
      { role: "assistant", text: `Updated src/auth/session.ts and verified tests passed.\n[raw=${id1}] [raw=${id2}]\n${filler}` },
      { role: "user", text: `Decision: keep strict token validation enabled.\n${filler}` },
      { role: "assistant", text: `TODO: add telemetry in src/runtime/savings.ts.\n${filler}` },
      { role: "user", text: "Latest user question stays untouched." },
    ]

    const result = compactHistoryMessages(messages, 4, { maxChars: 1_200 })
    expect(result.compactedCount).toBe(4)
    expect(result.savedChars).toBeGreaterThan(0)
    expect(result.messages.length).toBe(2)
    expect(result.messages[1]!.text).toBe("Latest user question stays untouched.")
    const summary = result.messages[0]!.text
    expect(summary.length).toBeLessThanOrEqual(1_200)
    expect(summary).toContain("src/auth/session.ts")
    expect(summary).toContain("Decision: keep strict token validation enabled.")
    expect(summary).toContain(id1)
    expect(summary).toContain(id2)
  })
})

describe("behavior config optimization flags", () => {
  test("parses valid optimization flags, defaults missing keys to false, and rejects invalid values", async () => {
    const dir = await mkdtemp(join(tmpdir(), "runrail-opt-cfg-"))
    try {
      const validPath = join(dir, "valid.json")
      await writeFile(validPath, JSON.stringify({ version: 1, optimization: { deferTools: true, modelTiering: true } }))
      const valid = await loadBehaviorConfigFile(validPath, { cwd: dir })
      expect(valid.optimization).toEqual({ deferTools: true, dynamicEffort: false, modelTiering: true })

      const badPath = join(dir, "bad.json")
      await writeFile(badPath, JSON.stringify({ version: 1, optimization: { deferTools: "yes" } }))
      await expect(loadBehaviorConfigFile(badPath, { cwd: dir })).rejects.toBeInstanceOf(BehaviorConfigError)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
