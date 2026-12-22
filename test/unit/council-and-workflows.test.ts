import { describe, expect, test } from "bun:test"
import { runAgentCliCommand } from "../../src/cli/agent-cli.ts"
import { HandoffContractError, parsePortableHandoff } from "../../src/handoff.ts"
import { SetupRuns, type SetupTurnPort } from "../../src/setups/runner.ts"
import { parseSetup } from "../../src/setups/schema.ts"
import { buildLegHandoff } from "../../src/workflows/handoff.ts"
import { WorkflowRuns } from "../../src/workflows/run.ts"
import { parseWorkflow, workflowGraph } from "../../src/workflows/schema.ts"
import type { WorkflowStore } from "../../src/workflows/store.ts"

const PLAN_JSON = (title: string): string =>
  `Here is the plan:\n\`\`\`json\n${JSON.stringify({ summary: title, steps: [{ title, detail: "implement and verify" }] })}\n\`\`\``

describe("Phase 3: Council Mode setup schema & runner", () => {
  test("accepts 2..4 council seats and rejects <2 or >4", () => {
    const base = {
      id: "council-1",
      name: "Council",
      roles: {
        executor: { route: "claude-code", access: "auto-edit" },
        council: [
          { route: "claude-code", access: "ask" },
          { route: "codex", access: "ask" },
        ],
      },
      rules: { reviewRounds: 0 },
    }
    const parsed = parseSetup(base)
    expect(parsed.roles.council?.length).toBe(2)
    expect(parsed.rules.approvePlan).toBe(true)

    expect(() =>
      parseSetup({ ...base, roles: { ...base.roles, council: [{ route: "claude-code" }] } }),
    ).toThrow("2 to 4 seats")

    expect(() =>
      parseSetup({
        ...base,
        roles: {
          ...base.roles,
          council: [
            { route: "claude-code" },
            { route: "codex" },
            { route: "gemini" },
            { route: "pi" },
            { route: "grok" },
          ],
        },
      }),
    ).toThrow("2 to 4 seats")
  })

  test("fan-out enforces plan/ask, tolerates 1 failed seat with quorum >= 2, and synthesizes", async () => {
    const setup = parseSetup({
      id: "council-quorum",
      name: "Council Quorum",
      roles: {
        council: [
          { route: "claude-code", access: "full" },
          { route: "codex", access: "full" },
          { route: "gemini", access: "full" },
        ],
        synthesizer: { route: "claude-code", access: "full" },
        executor: { route: "claude-code", access: "auto-edit" },
      },
      rules: { approvePlan: false, reviewRounds: 0, budget: { maxTurns: 10, maxMinutes: 10 } },
    })

    const seenModes: { role: string; mode: string; access: string; thread: string }[] = []
    const port: SetupTurnPort = {
      async turn(_runId, req) {
        seenModes.push({ role: req.role, mode: req.mode, access: req.access, thread: req.thread })
        if (req.thread.endsWith(":council:0")) return { ok: true, text: PLAN_JSON("Seat 1 approach") }
        if (req.thread.endsWith(":council:1")) return { ok: false, error: "timeout" }
        if (req.thread.endsWith(":council:2")) return { ok: true, text: PLAN_JSON("Seat 3 approach") }
        if (req.role === "synthesizer") {
          expect(req.prompt).toContain("Seat 1")
          expect(req.prompt).toContain("Seat 3")
          return { ok: true, text: PLAN_JSON("Merged council plan") }
        }
        return { ok: true, text: "done" }
      },
    }

    const runs = new SetupRuns({ check: async () => ({ id: "chk-1", passed: true, exitCode: 0, durationMs: 0, tail: "", truncated: false, timedOut: false, stopped: false }) })
    const started = runs.start(setup, "Add feature X", port)
    const final = await runs.settled(started.runId)

    expect(final.state).toBe("succeeded")
    expect(final.plan?.summary).toBe("Merged council plan")
    expect(final.councilResults?.filter((r) => r.status === "done").length).toBe(2)
    expect(final.councilResults?.filter((r) => r.status === "failed").length).toBe(1)

    const councilTurns = seenModes.filter((t) => t.thread.includes(":council:"))
    expect(councilTurns.length).toBe(3)
    for (const t of councilTurns) {
      expect(t.mode).toBe("plan")
      expect(t.access).toBe("ask")
    }
    const synthTurn = seenModes.find((t) => t.role === "synthesizer")
    expect(synthTurn?.mode).toBe("plan")
    expect(synthTurn?.access).toBe("ask")
  })

  test("fails cleanly with SETUP_COUNCIL_QUORUM when fewer than 2 seats succeed", async () => {
    const setup = parseSetup({
      id: "council-fail",
      name: "Council Fail",
      roles: {
        council: [{ route: "claude-code" }, { route: "codex" }],
        executor: { route: "claude-code" },
      },
      rules: { approvePlan: false, reviewRounds: 0, budget: { maxTurns: 10, maxMinutes: 10 } },
    })

    const port: SetupTurnPort = {
      async turn(_runId, req) {
        if (req.thread.endsWith(":council:0")) return { ok: true, text: PLAN_JSON("Only seat") }
        return { ok: false, error: "rate limited" }
      },
    }

    const runs = new SetupRuns({ check: async () => ({ id: "chk-1", passed: true, exitCode: 0, durationMs: 0, tail: "", truncated: false, timedOut: false, stopped: false }) })
    const started = runs.start(setup, "Do Y", port)
    const final = await runs.settled(started.runId)
    expect(final.state).toBe("failed")
    expect(final.error?.code).toBe("SETUP_COUNCIL_QUORUM")
  })
})

describe("Phase 2, 4b, 5: Workflows, Tag Team Handoff, Linear Triggers, Graph & CLI", () => {
  test("parses handoff mode, linear triggers, source-sync step, and builds DAG", () => {
    const wf = parseWorkflow({
      id: "relay-linear",
      name: "Linear Relay",
      trigger: { kind: "linear-issue-assigned", team: "ENG" },
      steps: [
        { id: "sync", kind: "source-sync", title: "Refresh docs", source: "repo-docs" },
        { id: "plan", kind: "agent", title: "Plan", prompt: "Plan it", runsOn: { route: "claude-code", access: "ask" }, readOnly: true, handoff: { mode: "carryover" } },
        { id: "build", kind: "agent", title: "Build", prompt: "Build it", runsOn: { route: "codex", access: "auto-edit" }, handoff: { mode: "portable" } },
        { id: "chk", kind: "check", title: "Test", command: "bun test", repeat: 1, timeoutMinutes: 5, retry: { step: "build", times: 2 } },
      ],
    })

    expect(wf.trigger).toEqual({ kind: "linear-issue-assigned", team: "ENG" })
    const graph = workflowGraph(wf)
    expect(graph.nodes.map((n) => n.id)).toEqual(["trigger", "sync", "plan", "build", "chk"])
    expect(graph.edges.some((e) => e.kind === "retry" && e.from === "chk" && e.to === "build")).toBe(true)

    const labeled = parseWorkflow({
      id: "linear-label",
      name: "Linear Label",
      trigger: { kind: "linear-issue-labeled", labels: ["bug", "urgent"] },
      steps: [{ id: "triage", kind: "agent", title: "Triage", prompt: "Triage", runsOn: { route: "claude-code", access: "ask" }, readOnly: true }],
    })
    expect(labeled.trigger).toEqual({ kind: "linear-issue-labeled", labels: ["bug", "urgent"] })
  })

  test("buildLegHandoff creates content-free PortableHandoff and rejects forbidden fields", async () => {
    const { leg } = await buildLegHandoff({
      mode: "portable",
      stepId: "plan",
      legIndex: 0,
      handoffId: "h-1",
      runId: "r-1",
      source: "claude-code",
      target: "codex",
      objective: "Add dark mode",
      acceptance: "Tests pass",
      completedNodeIds: ["plan"],
      remainingNodeIds: ["build"],
      changedPaths: ["src/theme.ts"],
    })
    expect(leg.portable.version).toBe(1)
    expect(leg.carryoverBytes).toBe(0)
    expect(() => parsePortableHandoff({ ...leg.portable, prompt: "should be rejected" })).toThrow(HandoffContractError)
  })

  test("agent CLI returns structured JSON for validate, graph, and compile", () => {
    const input = {
      id: "cli-wf",
      name: "CLI Test",
      trigger: { kind: "manual" },
      steps: [{ id: "a", kind: "agent", title: "Run", prompt: "Do it", runsOn: { route: "claude-code", access: "ask" }, readOnly: true }],
    }
    const res = runAgentCliCommand({ command: "workflow.graph", input })
    expect(res.ok).toBe(true)
    expect((res.data as { nodes: unknown[] }).nodes.length).toBe(2)

    const bad = runAgentCliCommand({ command: "setup.validate", input: { id: "bad" } })
    expect(bad.ok).toBe(false)
    expect(bad.error?.code).toBe("SETUP_INVALID")
  })

  test("WorkflowRuns executes source-sync step when configured and records note", async () => {
    const synced: string[] = []
    const wf = parseWorkflow({
      id: "sync-wf",
      name: "Sync Test",
      trigger: { kind: "manual" },
      where: "checkout",
      steps: [
        { id: "sync-docs", kind: "source-sync", title: "Sync docs", source: "repo-docs" },
        { id: "sync-notes", kind: "source-sync", title: "Sync notes", source: "team-notes" },
      ],
    })
    const store = {
      get: async () => ({ ...wf, runs: [] }),
      record: async () => undefined,
    } as unknown as WorkflowStore
    const runs = new WorkflowRuns({
      root: "/tmp",
      store,
      project: "test-proj",
      setups: { get: async () => { throw new Error("unused") } },
      setupRuns: new SetupRuns({ check: async () => ({ id: "chk-1", passed: true, exitCode: 0, durationMs: 0, tail: "", truncated: false, timedOut: false, stopped: false }) }),
      createWorktree: async () => { throw new Error("unused") },
      check: async () => ({ id: "chk-1", passed: true, exitCode: 0, durationMs: 0, tail: "", truncated: false, timedOut: false, stopped: false }),
      syncSource: async (sourceId) => {
        synced.push(sourceId)
        return sourceId === "repo-docs" ? { note: "indexed 4 files" } : undefined
      },
    })

    const started = await runs.startDefinition(wf, { kind: "manual" }, { checkout: true, record: false })
    const final = await runs.settled(started.runId)

    expect(final.state).toBe("succeeded")
    expect(synced).toEqual(["repo-docs", "team-notes"])
    expect(final.steps[0]?.status).toBe("done")
    expect(final.steps[0]?.note).toBe("indexed 4 files")
    expect(final.steps[1]?.status).toBe("done")
    expect(final.steps[1]?.note).toBe("synced team-notes")
  })

  test("WorkflowRuns fails cleanly with WORKFLOW_SOURCE_SYNC_UNAVAILABLE when unconfigured", async () => {
    const wf = parseWorkflow({
      id: "sync-missing",
      name: "Sync Missing",
      trigger: { kind: "manual" },
      where: "checkout",
      steps: [{ id: "sync", kind: "source-sync", title: "Sync docs", source: "repo-docs" }],
    })
    const store = {
      get: async () => ({ ...wf, runs: [] }),
      record: async () => undefined,
    } as unknown as WorkflowStore
    const runs = new WorkflowRuns({
      root: "/tmp",
      store,
      project: "test-proj",
      setups: { get: async () => { throw new Error("unused") } },
      setupRuns: new SetupRuns({ check: async () => ({ id: "chk-1", passed: true, exitCode: 0, durationMs: 0, tail: "", truncated: false, timedOut: false, stopped: false }) }),
      createWorktree: async () => { throw new Error("unused") },
      check: async () => ({ id: "chk-1", passed: true, exitCode: 0, durationMs: 0, tail: "", truncated: false, timedOut: false, stopped: false }),
    })

    const started = await runs.startDefinition(wf, { kind: "manual" }, { checkout: true, record: false })
    const final = await runs.settled(started.runId)

    expect(final.state).toBe("failed")
    expect(final.error?.code).toBe("WORKFLOW_SOURCE_SYNC_UNAVAILABLE")
    expect(final.steps[0]?.status).toBe("failed")
  })
})
