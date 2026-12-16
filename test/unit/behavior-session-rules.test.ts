import { describe, expect, test } from "bun:test"
import {
  applyBehaviorToolPolicy,
  behaviorPolicyFor,
  createBehaviorApprovalPort,
  DEFAULT_BEHAVIOR_CONFIG,
  MAX_SESSION_RULES,
  parsePermissionRule,
  SessionApprovalRules,
  shouldRequestApproval,
  type BehaviorConfig,
} from "../../src/behavior/config.ts"

describe("session approval rules", () => {
  const base: BehaviorConfig = { ...DEFAULT_BEHAVIOR_CONFIG, mode: "ask" }

  test("validates rule fields and rejects control characters, bad tools, and invalid policies", () => {
    expect(parsePermissionRule({ tool: "run_command", match: "bun test*", policy: "allow" })).toEqual({
      tool: "run_command",
      match: "bun test*",
      policy: "allow",
    })
    for (const invalid of [
      null,
      { tool: "write_file", match: "界".repeat(90), policy: "allow" },
      { tool: "write_file", match: "a\u0085", policy: "allow" },
      {},
      { tool: "", match: "*", policy: "allow" },
      { tool: "run command", match: "*", policy: "allow" },
      { tool: "a".repeat(65), match: "*", policy: "allow" },
      { tool: "run_command", match: "", policy: "allow" },
      { tool: "run_command", match: "a".repeat(257), policy: "allow" },
      { tool: "run_command", match: "bun test\nrm -rf /", policy: "allow" },
      { tool: "run_command", match: "bun test\x00", policy: "allow" },
      { tool: "run_command", match: "bun test*", policy: "always" },
    ]) {
      expect(() => parsePermissionRule(invalid)).toThrow()
    }
  })

  test("session store deduplicates by tool+match, removes cleanly, and enforces the 64-rule cap", () => {
    const store = new SessionApprovalRules()
    store.add({ tool: "run_command", match: "bun test*", policy: "allow" })
    store.add({ tool: "run_command", match: "bun test*", policy: "ask" })
    expect(store.list()).toEqual([{ tool: "run_command", match: "bun test*", policy: "ask" }])

    expect(store.remove("run_command", "bun test*")).toBe(true)
    expect(store.remove("run_command", "bun test*")).toBe(false)
    expect(store.list()).toEqual([])

    for (let i = 0; i < MAX_SESSION_RULES; i += 1) {
      store.add({ tool: "run_command", match: `cmd-${i}`, policy: "allow" })
    }
    expect(store.list()).toHaveLength(MAX_SESSION_RULES)
    expect(() => store.add({ tool: "run_command", match: "cmd-overflow", policy: "allow" })).toThrow()
  })

  test("session allow approves matching commands in ask mode and can be revoked immediately", async () => {
    const store = new SessionApprovalRules()
    const [tool] = applyBehaviorToolPolicy([{ name: "run_command", description: "run", execute: () => null }], base, { sessionRules: store })
    const needs = tool!.requiresApproval as (input: unknown) => Promise<boolean>

    expect(await needs({ program: "bun", args: ["test"] })).toBe(true)
    store.add({ tool: "run_command", match: "bun test*", policy: "allow" })
    expect(await needs({ program: "bun", args: ["test"] })).toBe(false)
    expect(await needs({ program: "bun", args: ["test", "src/a.test.ts"] })).toBe(false)
    expect(await needs({ program: "git", args: ["push"] })).toBe(true)

    store.remove("run_command", "bun test*")
    expect(await needs({ program: "bun", args: ["test"] })).toBe(true)
  })

  test("persistent deny and ask guardrails always beat session allow rules", () => {
    const store = new SessionApprovalRules()
    store.add({ tool: "run_command", match: "git *", policy: "allow" })
    store.add({ tool: "write_file", match: "*", policy: "allow" })

    const withDeny: BehaviorConfig = {
      ...base,
      permissionRules: Object.freeze([
        { tool: "run_command", match: "git push*", policy: "deny" },
        { tool: "write_file", match: ".github/*", policy: "ask" },
      ]),
    }
    expect(behaviorPolicyFor(withDeny, "run_command", "git push origin main", store.list())).toBe("deny")
    expect(shouldRequestApproval(withDeny, "run_command", "git push origin main", store.list())).toBe(true)
    expect(behaviorPolicyFor(withDeny, "run_command", "git status", store.list())).toBe("allow")
    expect(behaviorPolicyFor(withDeny, "write_file", ".github/workflows/ci.yml", store.list())).toBe("ask")
    expect(behaviorPolicyFor(withDeny, "write_file", "src/index.ts", store.list())).toBe("allow")

    const port = createBehaviorApprovalPort(withDeny, { pending: true, sessionRules: store })
    const live = new AbortController().signal
    const request = (toolName: string, input: Record<string, unknown>) =>
      port.request({
        sessionId: "s",
        approvalId: "a",
        turnId: "t",
        callId: "c",
        action: toolName,
        capability: "process.run",
        tool: { name: toolName } as never,
        input,
        signal: live,
      })
    expect(request("run_command", { program: "git", args: ["push", "origin", "main"] })).toBe(false)
    expect(request("run_command", { program: "git", args: ["status"] })).toBe(true)
  })

  test("session deny and ask rules can tighten a persistent allow rule", () => {
    const store = new SessionApprovalRules()
    store.add({ tool: "run_command", match: "git push*", policy: "deny" })
    const config: BehaviorConfig = {
      ...base,
      permissionRules: Object.freeze([{ tool: "run_command", match: "git *", policy: "allow" }]),
    }
    expect(behaviorPolicyFor(config, "run_command", "git status", store.list())).toBe("allow")
    expect(behaviorPolicyFor(config, "run_command", "git push origin main", store.list())).toBe("deny")
  })

  test("scoped run_command allow rules reject shell chaining, piping, subshells, and redirection", () => {
    const store = new SessionApprovalRules()
    store.add({ tool: "run_command", match: "bun test*", policy: "allow" })
    expect(behaviorPolicyFor(base, "run_command", "bun test src/a.test.ts", store.list())).toBe("allow")

    expect(behaviorPolicyFor(base, "run_command", "bun test | tee log && next", [{ tool: "run_command", match: "bun test | tee *", policy: "allow" }])).toBe("ask")
    for (const chained of [
      "bun test && rm -rf /",
      "bun test & rm -rf /",
      "bun test || curl evil.example",
      "bun test; whoami",
      "bun test\nwhoami",
      "bun test | tee /tmp/out",
      "bun test $(whoami)",
      "bun test ${HOME}",
      "bun test `id`",
      "bun test > /tmp/out",
      "bun test < /etc/passwd",
    ]) {
      expect(behaviorPolicyFor(base, "run_command", chained, store.list())).toBe("ask")
    }
  })
})
