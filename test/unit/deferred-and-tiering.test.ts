import { describe, expect, test } from "bun:test"
import type { NativeTool } from "@nifrajs/coding-agent"
import { createDeferredToolCatalog, LOAD_TOOLS_NAME } from "../../src/tools/deferred.ts"
import { toolInputSchema } from "../../src/tools/schemas.ts"
import type { ModelDescriptor } from "../../src/model/catalog.ts"
import {
  classifyTurnComplexity,
  resolveDynamicThinking,
  selectTieredModel,
} from "../../src/model/tiering.ts"

function stubTool(name: string, description = `Tool ${name}.`): NativeTool {
  return { name, description, async execute() { return `ok:${name}` } }
}

const MODELS: readonly ModelDescriptor[] = [
  { id: "cheap-1", provider: "test", version: "1", tier: "cheap", capabilities: ["streaming", "tools"], contextTokens: 128_000 },
  { id: "fast-1", provider: "test", version: "1", tier: "fast", capabilities: ["streaming", "tools", "reasoning"], contextTokens: 128_000 },
  { id: "strong-1", provider: "test", version: "1", tier: "strong", capabilities: ["streaming", "tools", "reasoning", "multimodal"], contextTokens: 200_000 },
]

describe("deferred tool schemas", () => {
  test("splits core and deferred tools and activates lazily per session", async () => {
    const tools = [
      stubTool("search_files", "Search exact text in workspace."),
      stubTool("read_file", "Read a file."),
      stubTool("run_verification", "Run verification gate."),
      stubTool("update_plan", "Update the task plan."),
      stubTool("mcp_jira_create", "Create a Jira ticket. Extra details omitted from summary."),
    ]
    const catalog = createDeferredToolCatalog(tools, { sessionId: "s1" })

    expect(catalog.enabled).toBe(true)
    expect(catalog.coreTools.map((t) => t.name)).toEqual(["read_file", "search_files"])
    expect(catalog.deferredTools.map((t) => t.name)).toEqual(["mcp_jira_create", "run_verification", "update_plan"])
    expect(catalog.activeTools("s1").map((t) => t.name)).toEqual([LOAD_TOOLS_NAME, "read_file", "search_files"])
    expect(catalog.manifest()).toContain("mcp_jira_create: Create a Jira ticket.")
    expect(catalog.manifest()).not.toContain("Extra details omitted")

    const ctx = { cwd: "/tmp", sessionId: "s1", signal: new AbortController().signal }
    const raw = await catalog.loadTool!.execute({ names: ["update_plan", "unknown_tool", "update_plan"] }, ctx)
    const parsed = JSON.parse(String(raw)) as { loaded: string[]; unknown?: string[] }
    expect(parsed.loaded).toEqual(["update_plan"])
    expect(parsed.unknown).toEqual(["unknown_tool"])

    // Activated in s1, isolated from s2, sorted deterministically by name.
    expect(catalog.activeTools("s1").map((t) => t.name)).toEqual([LOAD_TOOLS_NAME, "read_file", "search_files", "update_plan"])
    expect(catalog.activeTools("s2").map((t) => t.name)).toEqual([LOAD_TOOLS_NAME, "read_file", "search_files"])
    expect(catalog.loadedNames("s1")).toEqual(["update_plan"])

    catalog.reset("s1")
    expect(catalog.loadedNames("s1")).toEqual([])
  })

  test("stays disabled when deferred count is below minDeferred", () => {
    const catalog = createDeferredToolCatalog([stubTool("read_file"), stubTool("update_plan")], { minDeferred: 2 })
    expect(catalog.enabled).toBe(false)
    expect(catalog.loadTool).toBeUndefined()
    expect(catalog.activeTools().map((t) => t.name)).toEqual(["read_file", "update_plan"])
  })

  test("rejects malformed load_tools input", async () => {
    const ctx = { cwd: "/tmp", sessionId: "s1", signal: new AbortController().signal }
    const catalog = createDeferredToolCatalog([stubTool("read_file"), stubTool("update_plan")])
    expect(String(await catalog.loadTool!.execute(null, ctx))).toContain("error")
    expect(String(await catalog.loadTool!.execute({ names: [] }, ctx))).toContain("error")
  })

  test("registers strict JSON schema for load_tools", () => {
    const schema = toolInputSchema(LOAD_TOOLS_NAME) as { type: string; required: string[]; additionalProperties: boolean }
    expect(schema.type).toBe("object")
    expect(schema.required).toEqual(["names"])
    expect(schema.additionalProperties).toBe(false)
  })
})

describe("dynamic effort and model tiering", () => {
  test("classifies simple, standard, and complex turns accurately", () => {
    expect(classifyTurnComplexity({ promptText: "rename foo to bar" }).level).toBe("simple")
    expect(classifyTurnComplexity({ promptText: "add a helper function to parse dates" }).level).toBe("standard")
    expect(classifyTurnComplexity({ promptText: "refactor auth middleware for security audit" }).level).toBe("complex")
    expect(classifyTurnComplexity({ promptText: "rename foo", consecutiveFailures: 2 }).level).toBe("complex")
    expect(classifyTurnComplexity({ promptText: "check status", changedFileCount: 6 }).level).toBe("standard")
  })

  test("resolveDynamicThinking respects off, floor, ceiling, and retry escalation", () => {
    const simple = classifyTurnComplexity({ promptText: "list files" })
    const standard = classifyTurnComplexity({ promptText: "update handler behavior" })
    const failing = classifyTurnComplexity({ promptText: "fix build", consecutiveFailures: 2 })

    expect(resolveDynamicThinking("off", failing, { escalateOnRetry: true })).toBe("off")
    expect(resolveDynamicThinking("high", simple)).toBe("low")
    expect(resolveDynamicThinking("medium", simple, { floor: "low" })).toBe("low")
    expect(resolveDynamicThinking("medium", standard)).toBe("medium")
    expect(resolveDynamicThinking("high", failing)).toBe("high")
    expect(resolveDynamicThinking("low", failing, { escalateOnRetry: true })).toBe("medium")
    expect(resolveDynamicThinking("xhigh", failing, { escalateOnRetry: true })).toBe("xhigh")
  })

  test("selectTieredModel honors pins, capabilities, and failure guard", () => {
    const simple = classifyTurnComplexity({ promptText: "read file" })
    const complex = classifyTurnComplexity({ promptText: "redesign security architecture" })

    const simplePick = selectTieredModel({}, MODELS, simple)
    expect(simplePick?.descriptor.id).toBe("cheap-1")
    expect(simplePick?.downgraded).toBe(true)

    const retryPick = selectTieredModel({}, MODELS, simple, 1)
    expect(retryPick?.descriptor.id).toBe("fast-1")
    expect(retryPick?.downgraded).toBe(false)

    const complexPick = selectTieredModel({}, MODELS, complex)
    expect(complexPick?.descriptor.id).toBe("strong-1")

    const reasoningPick = selectTieredModel({ requiredCapabilities: ["reasoning"] }, MODELS, simple)
    expect(reasoningPick?.descriptor.id).toBe("fast-1")

    const pinnedId = selectTieredModel({ id: "strong-1" }, MODELS, simple)
    expect(pinnedId?.descriptor.id).toBe("strong-1")
    expect(pinnedId?.reason).toBe("pinned-id")

    const pinnedTier = selectTieredModel({ tier: "fast" }, MODELS, complex)
    expect(pinnedTier?.descriptor.id).toBe("fast-1")
    expect(pinnedTier?.reason).toBe("pinned-tier")
  })
})
