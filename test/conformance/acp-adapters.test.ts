import { describe, expect, test } from "bun:test"
import { AcpAgentBackend } from "../../src/backend/acp-agent.ts"
import { CommandAgentBackendError } from "../../src/backend/command-agent.ts"
import {
  GEMINI_HARNESS_DESCRIPTOR,
  createGeminiHarness,
  createGeminiHarnessAdapter,
  geminiSettingArguments,
} from "../../src/harness/gemini.ts"
import {
  GOOSE_HARNESS_DESCRIPTOR,
  createGooseHarness,
  createGooseHarnessAdapter,
} from "../../src/harness/goose.ts"
import {
  GROK_HARNESS_DESCRIPTOR,
  createGrokHarness,
  createGrokHarnessAdapter,
  grokSettingArguments,
} from "../../src/harness/grok.ts"
import {
  OPENCODE_HARNESS_DESCRIPTOR,
  createOpenCodeHarness,
  createOpenCodeHarnessAdapter,
  openCodePermission,
} from "../../src/harness/opencode.ts"

describe("ACP adapter conformance: OpenCode", () => {
  test("descriptor declares expected ACP identity, auth, controls, and capabilities", () => {
    expect(OPENCODE_HARNESS_DESCRIPTOR.id).toBe("opencode")
    expect(OPENCODE_HARNESS_DESCRIPTOR.name).toBe("OpenCode")
    expect(OPENCODE_HARNESS_DESCRIPTOR.kind).toBe("opencode")
    expect(OPENCODE_HARNESS_DESCRIPTOR.protocolVersion).toBe("acp.v1")
    expect(OPENCODE_HARNESS_DESCRIPTOR.classification).toBe("adapter")
    expect(OPENCODE_HARNESS_DESCRIPTOR.firstParty).toBe(true)
    expect(OPENCODE_HARNESS_DESCRIPTOR.defaultAuthMode).toBe("subscription")
    expect(OPENCODE_HARNESS_DESCRIPTOR.authModes).toEqual(["caller", "environment", "subscription"])
    expect(OPENCODE_HARNESS_DESCRIPTOR.controls).toContain("fork")
    expect(OPENCODE_HARNESS_DESCRIPTOR.capabilities).toContain("fork")
    expect(OPENCODE_HARNESS_DESCRIPTOR.features).toContain("fork")
    expect(Object.isFrozen(OPENCODE_HARNESS_DESCRIPTOR)).toBe(true)
  })

  test("openCodePermission enforces tool gating across every permission mode", () => {
    expect(openCodePermission("bypass")).toBeUndefined()

    const plan = JSON.parse(openCodePermission("plan") ?? "{}") as Record<string, string>
    expect(plan).toEqual({
      edit: "deny",
      bash: "deny",
      webfetch: "ask",
      websearch: "ask",
      codesearch: "ask",
    })

    for (const mode of ["accept-edits", "auto"] as const) {
      const rules = JSON.parse(openCodePermission(mode) ?? "{}") as Record<string, string>
      expect(rules).toEqual({
        bash: "ask",
        webfetch: "ask",
        websearch: "ask",
        codesearch: "ask",
      })
      expect(rules.edit).toBeUndefined()
    }

    for (const mode of ["ask", undefined] as const) {
      const rules = JSON.parse(openCodePermission(mode) ?? "{}") as Record<string, string>
      expect(rules).toEqual({
        edit: "ask",
        bash: "ask",
        webfetch: "ask",
        websearch: "ask",
        codesearch: "ask",
      })
    }
  })

  test("adapter factory returns frozen descriptor and creates AcpAgentBackend", () => {
    const adapter = createOpenCodeHarnessAdapter({ launch: { permissionMode: "ask" } })
    expect(adapter.descriptor).toBe(OPENCODE_HARNESS_DESCRIPTOR)
    expect(Object.isFrozen(adapter)).toBe(true)
    const backend = adapter.create({ cwd: "/tmp", requestedFeatures: [] })
    expect(backend).toBeInstanceOf(AcpAgentBackend)
    expect(createOpenCodeHarness({ launch: { permissionMode: "bypass" } })).toBeInstanceOf(AcpAgentBackend)
  })
})

describe("ACP adapter conformance: Gemini CLI", () => {
  test("descriptor declares expected ACP identity, auth, controls, and capabilities", () => {
    expect(GEMINI_HARNESS_DESCRIPTOR.id).toBe("gemini")
    expect(GEMINI_HARNESS_DESCRIPTOR.name).toBe("Gemini CLI")
    expect(GEMINI_HARNESS_DESCRIPTOR.kind).toBe("gemini")
    expect(GEMINI_HARNESS_DESCRIPTOR.protocolVersion).toBe("acp.v1")
    expect(GEMINI_HARNESS_DESCRIPTOR.classification).toBe("adapter")
    expect(GEMINI_HARNESS_DESCRIPTOR.firstParty).toBe(true)
    expect(GEMINI_HARNESS_DESCRIPTOR.defaultAuthMode).toBe("subscription")
    expect(GEMINI_HARNESS_DESCRIPTOR.authModes).toEqual(["caller", "environment", "subscription"])
    expect(GEMINI_HARNESS_DESCRIPTOR.controls).toContain("model")
    expect(GEMINI_HARNESS_DESCRIPTOR.controls).not.toContain("fork")
    expect(Object.isFrozen(GEMINI_HARNESS_DESCRIPTOR)).toBe(true)
  })

  test("geminiSettingArguments maps model flag only", () => {
    expect(geminiSettingArguments({})).toEqual([])
    expect(geminiSettingArguments({ effort: "high" })).toEqual([])
    expect(geminiSettingArguments({ model: "gemini-2.5-pro" })).toEqual(["--model", "gemini-2.5-pro"])
    expect(geminiSettingArguments({ model: "gemini-2.5-flash", effort: "low" })).toEqual(["--model", "gemini-2.5-flash"])
    expect(Object.isFrozen(geminiSettingArguments({ model: "gemini-2.5-pro" }))).toBe(true)
  })

  test("rejects apiKey without an isolated configDir and accepts it with configDir", () => {
    let caught: unknown
    try {
      createGeminiHarness({ apiKey: async () => "test-placeholder-key" })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(CommandAgentBackendError)
    expect((caught as CommandAgentBackendError).code).toBe("COMMAND_AGENT_INVALID")

    const withHome = createGeminiHarness({
      configDir: "/tmp/runrail-gemini-home-test",
      apiKey: async () => "test-placeholder-key",
    })
    expect(withHome).toBeInstanceOf(AcpAgentBackend)
  })

  test("adapter factory returns frozen descriptor and creates AcpAgentBackend", () => {
    const adapter = createGeminiHarnessAdapter()
    expect(adapter.descriptor).toBe(GEMINI_HARNESS_DESCRIPTOR)
    expect(Object.isFrozen(adapter)).toBe(true)
    expect(adapter.create({ cwd: "/tmp", requestedFeatures: [] })).toBeInstanceOf(AcpAgentBackend)
  })
})

describe("ACP adapter conformance: Goose", () => {
  test("descriptor declares expected ACP identity, auth, controls, and capabilities", () => {
    expect(GOOSE_HARNESS_DESCRIPTOR.id).toBe("goose")
    expect(GOOSE_HARNESS_DESCRIPTOR.name).toBe("Goose")
    expect(GOOSE_HARNESS_DESCRIPTOR.kind).toBe("goose")
    expect(GOOSE_HARNESS_DESCRIPTOR.protocolVersion).toBe("acp.v1")
    expect(GOOSE_HARNESS_DESCRIPTOR.classification).toBe("adapter")
    expect(GOOSE_HARNESS_DESCRIPTOR.firstParty).toBe(true)
    expect(GOOSE_HARNESS_DESCRIPTOR.defaultAuthMode).toBe("subscription")
    expect(GOOSE_HARNESS_DESCRIPTOR.authModes).toEqual(["caller", "environment", "subscription"])
    expect(GOOSE_HARNESS_DESCRIPTOR.controls).toContain("approve")
    expect(GOOSE_HARNESS_DESCRIPTOR.controls).toContain("model")
    expect(GOOSE_HARNESS_DESCRIPTOR.controls).not.toContain("fork")
    expect(Object.isFrozen(GOOSE_HARNESS_DESCRIPTOR)).toBe(true)
  })

  test("adapter factory returns frozen descriptor and creates AcpAgentBackend", () => {
    const adapter = createGooseHarnessAdapter()
    expect(adapter.descriptor).toBe(GOOSE_HARNESS_DESCRIPTOR)
    expect(Object.isFrozen(adapter)).toBe(true)
    expect(adapter.create({ cwd: "/tmp", requestedFeatures: [] })).toBeInstanceOf(AcpAgentBackend)
    expect(createGooseHarness({ command: "goose" })).toBeInstanceOf(AcpAgentBackend)
  })
})

describe("ACP adapter conformance: Grok Build", () => {
  test("descriptor declares subscription-only ACP identity, controls, and capabilities", () => {
    expect(GROK_HARNESS_DESCRIPTOR.id).toBe("grok")
    expect(GROK_HARNESS_DESCRIPTOR.name).toBe("Grok Build")
    expect(GROK_HARNESS_DESCRIPTOR.kind).toBe("grok")
    expect(GROK_HARNESS_DESCRIPTOR.protocolVersion).toBe("acp.v1")
    expect(GROK_HARNESS_DESCRIPTOR.classification).toBe("adapter")
    expect(GROK_HARNESS_DESCRIPTOR.firstParty).toBe(true)
    expect(GROK_HARNESS_DESCRIPTOR.defaultAuthMode).toBe("subscription")
    expect(GROK_HARNESS_DESCRIPTOR.authModes).toEqual(["subscription"])
    expect(GROK_HARNESS_DESCRIPTOR.controls).toContain("model")
    expect(GROK_HARNESS_DESCRIPTOR.controls).not.toContain("fork")
    expect(Object.isFrozen(GROK_HARNESS_DESCRIPTOR)).toBe(true)
  })

  test("grokSettingArguments appends model and reasoning effort flags before stdio", () => {
    expect(grokSettingArguments({})).toEqual(["stdio"])
    expect(grokSettingArguments({ model: "grok-3" })).toEqual(["--model", "grok-3", "stdio"])
    expect(grokSettingArguments({ effort: "high" })).toEqual(["--reasoning-effort", "high", "stdio"])
    expect(grokSettingArguments({ model: "grok-3", effort: "medium" })).toEqual([
      "--model",
      "grok-3",
      "--reasoning-effort",
      "medium",
      "stdio",
    ])
    expect(Object.isFrozen(grokSettingArguments({}))).toBe(true)
  })

  test("adapter factory returns frozen descriptor and creates AcpAgentBackend", () => {
    const adapter = createGrokHarnessAdapter()
    expect(adapter.descriptor).toBe(GROK_HARNESS_DESCRIPTOR)
    expect(Object.isFrozen(adapter)).toBe(true)
    expect(adapter.create({ cwd: "/tmp", requestedFeatures: [] })).toBeInstanceOf(AcpAgentBackend)
    expect(createGrokHarness({ command: "grok" })).toBeInstanceOf(AcpAgentBackend)
  })
})
