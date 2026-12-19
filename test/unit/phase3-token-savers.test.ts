import { describe, expect, test } from "bun:test"
import type { NativeTool } from "@nifrajs/coding-agent"
import { CODE_MODE_SDK_DTS } from "../../src/codemode/sdk.ts"
import {
  SHORTENED_TOOL_RESULT,
  canonicalizeJson,
  canonicalizeTools,
  maskToolResult,
  promptCacheKey,
} from "../../src/providers/tool-history.ts"
import { ToolLoopGuard } from "../../src/tools/loop-guard.ts"

describe("Phase 3 token-saving & prefix-stability helpers", () => {
  test("maskToolResult keeps tiny results verbatim, never inflates medium pith outputs, and preserves pith artifact IDs", () => {
    expect(maskToolResult("ok")).toBe("ok")

    const longPlain = "x".repeat(500)
    expect(maskToolResult(longPlain)).toBe(SHORTENED_TOOL_RESULT)

    const id = "a".repeat(64)
    const mediumPith = `${"x".repeat(60)} [pith: condensed | raw=${id}]`
    // Must not inflate a ~150-char result into a 199-char stub.
    expect(maskToolResult(mediumPith)).toBe(mediumPith)

    const longPith = `${"log\n".repeat(100)}[pith: condensed 4000 B -> generic | raw=${id}]\n`
    const masked = maskToolResult(longPith)
    expect(masked).toBe(`${SHORTENED_TOOL_RESULT} [raw=${id}]`)
    expect(masked.length).toBeLessThan(longPith.length)
  })

  test("canonicalizeTools and canonicalizeJson are deterministic, cycle-safe, and preserve non-plain objects", () => {
    const toolsA = [{ name: "write_file" }, { name: "read_file" }, { name: "code_mode" }]
    const descA = ["write desc", "read desc", "code desc"]
    const toolsB = [{ name: "code_mode" }, { name: "write_file" }, { name: "read_file" }]
    const descB = ["code desc", "write desc", "read desc"]

    expect(canonicalizeTools(toolsA, descA)).toEqual(canonicalizeTools(toolsB, descB))

    const schemaA = { properties: { z: { type: "string" }, a: { type: "number" } }, type: "object" }
    const schemaB = { type: "object", properties: { a: { type: "number" }, z: { type: "string" } } }
    expect(JSON.stringify(canonicalizeJson(schemaA))).toBe(JSON.stringify(canonicalizeJson(schemaB)))

    const cyclic: Record<string, unknown> = { a: 1 }
    cyclic.self = cyclic
    expect(JSON.stringify(canonicalizeJson(cyclic))).toBe('{"a":1,"self":"[Circular]"}')

    const now = new Date("2026-12-19T00:00:00.000Z")
    expect(canonicalizeJson({ when: now })).toEqual({ when: now })
  })

  test("promptCacheKey sanitizes, bounds <= 64 ASCII chars, and avoids prefix collisions on long IDs", () => {
    expect(promptCacheKey("")).toBeUndefined()
    expect(promptCacheKey("   ")).toBeUndefined()
    expect(promptCacheKey("sess-123/abc")).toBe("rr_sess-123_abc")

    const sharedPrefix = "org-project-branch-".repeat(5)
    const keyA = promptCacheKey(`${sharedPrefix}session-alpha`)
    const keyB = promptCacheKey(`${sharedPrefix}session-beta`)
    expect(keyA).toBeDefined()
    expect(keyB).toBeDefined()
    expect(keyA!.length).toBeLessThanOrEqual(64)
    expect(keyB!.length).toBeLessThanOrEqual(64)
    expect(keyA).not.toBe(keyB)
  })

  test("CODE_MODE_SDK_DTS stays compact while preserving all namespaces", () => {
    expect(CODE_MODE_SDK_DTS.length).toBeLessThan(3_800)
    expect(CODE_MODE_SDK_DTS).toContain("type Loc=")
    expect(CODE_MODE_SDK_DTS).toContain("type CallItem=")
    expect(CODE_MODE_SDK_DTS).toContain("fcg:")
    expect(CODE_MODE_SDK_DTS).toContain("lsp: {")
    expect(CODE_MODE_SDK_DTS).toContain("editBatch(")
    expect(CODE_MODE_SDK_DTS).toContain("pith:")
  })

  test("ToolLoopGuard blocks repeated identical failures, distinguishes large payloads, and handles BigInt/cycles", async () => {
    let calls = 0
    const flaky: NativeTool = {
      name: "run_command",
      description: "test tool",
      capabilities: ["process.exec"],
      requiresApproval: false,
      execute: async (input) => {
        calls += 1
        const arg = (input as { ok?: boolean }).ok
        return arg === true ? { ok: true, status: 0 } : { ok: false, status: 1 }
      },
    }

    const guard = new ToolLoopGuard({ maxRepeats: 3 })
    const wrapped = guard.wrap(flaky)
    const ctx = { signal: new AbortController().signal } as Parameters<NativeTool["execute"]>[1]

    // First 3 identical failing calls execute normally.
    await wrapped.execute({ cmd: "cargo test", a: 1, b: 2 }, ctx)
    await wrapped.execute({ b: 2, cmd: "cargo test", a: 1 }, ctx)
    await wrapped.execute({ a: 1, b: 2, cmd: "cargo test" }, ctx)
    expect(calls).toBe(3)

    // 4th identical failing call is short-circuited without invoking underlying tool.
    const blocked = (await wrapped.execute({ cmd: "cargo test", a: 1, b: 2 }, ctx)) as {
      ok: boolean
      loopGuarded?: boolean
      error?: string
    }
    expect(calls).toBe(3)
    expect(blocked.ok).toBe(false)
    expect(blocked.loopGuarded).toBe(true)
    expect(blocked.error).toBe("LOOP_GUARD")

    // Large (>4 KiB) payloads differing only past byte 4096 with same length must NOT collide.
    const bigPrefix = "a".repeat(5_000)
    await wrapped.execute({ body: `${bigPrefix}1` }, ctx)
    await wrapped.execute({ body: `${bigPrefix}1` }, ctx)
    await wrapped.execute({ body: `${bigPrefix}1` }, ctx)
    const distinctBig = (await wrapped.execute({ body: `${bigPrefix}2` }, ctx)) as {
      ok: boolean
      loopGuarded?: boolean
    }
    expect(distinctBig.loopGuarded).toBeUndefined()
    expect(calls).toBe(7)

    // BigInt and circular payloads must not crash signature computation.
    const cyclic: Record<string, unknown> = { count: 42n }
    cyclic.self = cyclic
    await wrapped.execute(cyclic, ctx)
    expect(calls).toBe(8)

    // A succeeding call resets the streak.
    const okRes = (await wrapped.execute({ ok: true }, ctx)) as { ok: boolean }
    expect(okRes.ok).toBe(true)
    expect(calls).toBe(9)
  })
})
