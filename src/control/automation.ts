import { randomUUID } from "node:crypto"
import type { RunrailControlInput } from "../control.ts"
import { CHECK_DEFAULT_TIMEOUT_MS, CHECK_MAX_TIMEOUT_MS, CheckError } from "../check/run.ts"
import { SetupError } from "../setups/schema.ts"
import { EvalError, MAX_CASES, parseSuite } from "../evals/suite.ts"
import { mineCandidates, validateCase } from "../evals/mine.ts"
import { memoryLabel, pinnedBlock, recallBlock } from "../memory/block.ts"
import { MemoryService, resolveProjectKey } from "../memory/service.ts"
import { MemoryError } from "../memory/types.ts"
import { MAX_TASK_INPUT, MAX_WEBHOOK_INPUT } from "../workflows/run.ts"
import { pullRequestRef } from "../workflows/pull-requests.ts"
import { isWorkflowEvalEligible, parseProposalBlock, parseWorkflow, WORKFLOW_TEMPLATES, WorkflowError, type Workflow } from "../workflows/schema.ts"
import { botIssueRef } from "../bots/runner.ts"
import { BOT_TEMPLATES, BotError, parseBot, type BotTrigger } from "../bots/schema.ts"
import { parseSetup, parseSetupRole } from "../setups/schema.ts"
import { parseWorktreeId } from "../git/index.ts"
import { ControlRpcError, invalid } from "./errors.ts"
import type { ControlServices } from "./types.ts"
import { isRecord, parseOptionalBound } from "./validators.ts"

const MAX_SETUP_TASK = 20_000

/** Setups: the person's and the project's, and runs of them in this project. */
export async function setupRpc(services: ControlServices, method: string, params: Record<string, unknown>): Promise<unknown> {
  const runId = (): string => (typeof params.runId === "string" && params.runId.length <= 80 ? params.runId : invalid("runId is required"))
  try {
    switch (method) {
      case "setup.list":
        return await services.setups.list()
      case "setup.save":
        return await services.setups.save(params.setup)
      case "setup.delete":
        return await services.setups.delete(typeof params.id === "string" ? params.id : invalid("id is required"))
      case "setup.trust":
        return await services.setups.trust(typeof params.id === "string" ? params.id : invalid("id is required"), params.digest)
      case "setup.run.start": {
        const task = params.task
        if (typeof task !== "string" || task.trim().length === 0 || task.length > MAX_SETUP_TASK || task.includes("\0")) invalid(`task must be text up to ${String(MAX_SETUP_TASK)} characters`)
        if (params.checkout !== undefined && typeof params.checkout !== "boolean") invalid("checkout must be true or false")
        const setup = params.setup === undefined ? await services.setups.runnable(typeof params.setupId === "string" ? params.setupId : invalid("setupId or setup is required")) : parseSetup(params.setup)
        // In the checkout, the run's turns and checks work in the project's own folder instead of a worktree.
        return services.setupRuns.start(setup, task.trim(), undefined, params.checkout === true ? { checkout: true } : {})
      }
      case "setup.run.status":
        return services.setupRuns.status(runId())
      case "setup.run.list":
        return { runs: services.setupRuns.list() }
      case "setup.run.answer":
        return services.setupRuns.answer(runId(), typeof params.stepId === "string" ? params.stepId : invalid("stepId is required"), params)
      case "setup.run.restore":
        return { runs: await services.setupRuns.restore() }
      default:
        return await services.setupRuns.stop(runId())
    }
  } catch (error) {
    if (!(error instanceof SetupError)) throw error
    const status = error.code === "SETUP_INVALID" ? 400 : error.code === "SETUP_NOT_FOUND" || error.code === "SETUP_RUN_NOT_FOUND" ? 404 : error.code === "SETUP_LIMIT" ? 429 : error.code === "SETUP_STORE_FAILED" ? 500 : 409
    throw new ControlRpcError(`CONTROL_${error.code}`, status, error.message)
  }
}

/** Workflows: this project's, every project's for the app's scheduler, and runs of them here. */
export async function workflowRpc(services: ControlServices, root: string, method: string, params: Record<string, unknown>): Promise<unknown> {
  const project = await resolveProjectKey(root)
  const id = (): string => (typeof params.id === "string" && params.id.length <= 64 ? params.id : invalid("id is required"))
  const runId = (): string => (typeof params.runId === "string" && params.runId.length <= 80 ? params.runId : invalid("runId is required"))
  // A setup step names a setup this project can run.
  const known = async (workflow: Workflow): Promise<Workflow> => {
    // Nothing polls Linear yet: such a workflow would save, show as on, and never run.
    if (workflow.trigger.kind === "linear-issue-assigned" || workflow.trigger.kind === "linear-issue-labeled") throw new WorkflowError("WORKFLOW_INVALID", "Linear issue triggers are not available yet")
    for (const step of workflow.steps) if (step.kind === "setup") await services.setups.get(step.setupId)
    return workflow
  }
  try {
    switch (method) {
      case "workflow.templates":
        return { templates: WORKFLOW_TEMPLATES }
      case "workflow.list": {
        const live = new Set(services.workflowRuns.list().map((run) => run.runId))
        const now = Date.now()
        const listed = await services.workflows.list(params.all === true ? undefined : project)
        // A run this engine does not hold, past its budget, ended with an engine that stopped.
        return {
          workflows: listed.map((item) => ({
            ...item,
            runs: item.runs.map((run) => ((run.state === "running" || run.state === "waiting") && !live.has(run.runId) && run.startedAt + item.budget.maxMinutes * 60_000 < now ? { ...run, state: "failed", error: "WORKFLOW_INTERRUPTED" } : run)),
          })),
        }
      }
      case "workflow.get":
        return await services.workflows.get(id(), project)
      case "workflow.save":
        return await services.workflows.save(await known(parseWorkflow(params.workflow)), { project, root })
      case "workflow.propose": {
        // An agent's proposal is stored as proposed and never runs until the person approves it.
        const raw = typeof params.workflow === "object" && params.workflow !== null && !Array.isArray(params.workflow) ? (params.workflow as Record<string, unknown>) : typeof params.message === "string" ? parseProposalBlock(params.message) : undefined
        if (raw === undefined) invalid("workflow or a message ending with a workflow block is required")
        const thread = typeof params.thread === "string" && params.thread.trim().length > 0 ? params.thread.replace(/[\r\n]+/g, " ").trim().slice(0, 120) : undefined
        const taken = new Set((await services.workflows.list()).map((item) => item.id))
        const base = typeof raw.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,50}$/.test(raw.id) ? raw.id : "proposed"
        let free = base
        for (let n = 2; taken.has(free); n += 1) free = `${base}-${String(n)}`
        const workflow = parseWorkflow({ ...raw, id: free, state: "proposed", ...(thread === undefined ? {} : { proposedBy: { thread } }) }, { runsOn: parseSetupRole(params.runsOn, "runsOn") })
        return await services.workflows.save(await known(workflow), { project, root })
      }
      case "workflow.approve":
        return await services.workflows.setState(id(), project, "on")
      case "workflow.enable": {
        const current = await services.workflows.get(id(), project)
        if (current.state === "proposed") throw new WorkflowError("WORKFLOW_PROPOSED", "approve a proposed workflow before turning it on or off")
        return await services.workflows.setState(current.id, project, params.on === true ? "on" : "off")
      }
      case "workflow.delete":
        return await services.workflows.delete(id(), project)
      case "workflow.due":
        return { due: await services.workflows.due(Date.now(), services.pullRequestsFor, services.issuesFor) }
      case "workflow.upcoming":
        return await services.workflows.upcoming(Date.now())
      case "workflow.run.start": {
        const trigger =
          params.trigger === undefined
            ? "manual"
            : params.trigger === "manual" ||
                params.trigger === "schedule" ||
                params.trigger === "pr-review-requested" ||
                params.trigger === "pr-opened" ||
                params.trigger === "github-issue-opened" ||
                params.trigger === "webhook"
              ? params.trigger
              : invalid("trigger must be manual, schedule, pr-review-requested, pr-opened, github-issue-opened or webhook")
        const [pr] = params.pr === undefined ? [] : pullRequestRef(params.pr)
        if (params.pr !== undefined && pr === undefined) invalid("pr must name a pull request number")
        const [issue] = params.issue === undefined ? [] : botIssueRef(params.issue)
        if (params.issue !== undefined && issue === undefined) invalid("issue must name an issue number")
        const input = params.input === undefined ? undefined : webhookInput(params.input, trigger)
        const task =
          params.task === undefined
            ? undefined
            : typeof params.task === "string" && params.task.trim().length > 0 && params.task.length <= MAX_TASK_INPUT && !params.task.includes("\0")
              ? params.task.trim()
              : invalid(`task must be text up to ${String(MAX_TASK_INPUT)} characters`)
        const checkout = params.checkout === true
        return await services.workflowRuns.start(
          id(),
          { kind: trigger, ...(pr === undefined ? {} : { pr }), ...(issue === undefined ? {} : { issue }), ...(input === undefined ? {} : { input }), ...(task === undefined ? {} : { task }) },
          checkout ? { checkout: true } : {},
        )
      }
      case "workflow.run.status":
        return services.workflowRuns.status(runId())
      case "workflow.run.list":
        return { runs: services.workflowRuns.list() }
      case "workflow.run.answer":
        return services.workflowRuns.answer(runId(), typeof params.stepId === "string" ? params.stepId : invalid("stepId is required"), params.approved === true)
      default:
        return await services.workflowRuns.stop(runId())
    }
  } catch (error) {
    if (error instanceof SetupError) throw new ControlRpcError(`CONTROL_${error.code}`, error.code === "SETUP_NOT_FOUND" ? 404 : error.code === "SETUP_UNTRUSTED" ? 409 : 400, error.message)
    if (!(error instanceof WorkflowError)) throw error
    const status =
      error.code === "WORKFLOW_INVALID"
        ? 400
        : error.code === "WORKFLOW_NOT_FOUND" || error.code === "WORKFLOW_RUN_NOT_FOUND"
          ? 404
          : error.code === "WORKFLOW_RATE_LIMITED"
            ? 429
            : error.code === "WORKFLOW_STORE_FAILED"
              ? 500
              : 409
    throw new ControlRpcError(`CONTROL_${error.code}`, status, error.message)
  }
}

/** Local-first bots: per-bot manifests, SOUL.md, isolated bot:<id> memory, and bounded runs. */
export async function botRpc(services: ControlServices, root: string, method: string, params: Record<string, unknown>): Promise<unknown> {
  const project = await resolveProjectKey(root)
  const id = (): string => (typeof params.id === "string" && params.id.length <= 64 ? params.id : invalid("id is required"))
  const runId = (): string => (typeof params.runId === "string" && params.runId.length <= 80 ? params.runId : invalid("runId is required"))
  const visible = async (botId: string) => {
    const bot = await services.bots.get(botId)
    if (bot.project !== undefined && bot.project !== project) throw new BotError("BOT_NOT_FOUND", "no bot has that id")
    return bot
  }
  try {
    switch (method) {
      case "bot.templates":
        return { templates: BOT_TEMPLATES }
      case "bot.list": {
        const live = new Set(services.botRuns.list().map((run) => run.runId))
        const now = Date.now()
        const all = await services.bots.list()
        const listed = params.all === true ? all : all.filter((item) => item.project === undefined || item.project === project)
        return {
          bots: listed.map((item) => ({
            ...item,
            runs: item.runs.map((run) => ((run.state === "running" || run.state === "waiting") && !live.has(run.runId) && run.startedAt + item.budget.maxMinutes * 60_000 < now ? { ...run, state: "failed", error: "BOT_INTERRUPTED" } : run)),
          })),
        }
      }
      case "bot.get": {
        const bot = await visible(id())
        const soul = await services.bots.readSoul(bot.id)
        return { bot, soul }
      }
      case "bot.save": {
        if (typeof params.bot !== "object" || params.bot === null || Array.isArray(params.bot)) invalid("bot must be an object")
        const raw = { ...(params.bot as Record<string, unknown>) }
        // Never let callers inject an arbitrary filesystem root outside this server's workspace.
        delete raw.project
        delete raw.root
        const scoped = params.global === true ? raw : { ...raw, project, root }
        const parsed = parseBot(scoped)
        // Prevent overwriting a bot owned by another project.
        const existing = await services.bots.get(parsed.id).catch(() => undefined)
        if (existing !== undefined && existing.project !== undefined && existing.project !== project) {
          throw new BotError("BOT_EXISTS", "a bot with that id belongs to another project")
        }
        const bot = await services.bots.save(parsed, ...(params.soul === undefined ? [] : [{ soul: params.soul }]))
        const soul = await services.bots.readSoul(bot.id)
        return { bot, soul }
      }
      case "bot.soul.get": {
        const bot = await visible(id())
        return { id: bot.id, soul: await services.bots.readSoul(bot.id) }
      }
      case "bot.soul.set": {
        const bot = await visible(id())
        const updated = await services.bots.writeSoul(bot.id, params.soul)
        return { bot: updated, soul: await services.bots.readSoul(bot.id) }
      }
      case "bot.enable": {
        const bot = await visible(id())
        return { bot: await services.bots.setState(bot.id, params.on === true ? "on" : "off") }
      }
      case "bot.delete": {
        const bot = await visible(id())
        for (const run of services.botRuns.list()) {
          if (run.botId === bot.id && (run.state === "running" || run.state === "waiting")) {
            await services.botRuns.stop(run.runId).catch(() => undefined)
          }
        }
        return await services.bots.delete(bot.id)
      }
      case "bot.due": {
        const due = await services.bots.due(
          Date.now(),
          { listIssues: services.issuesFor, listPullRequests: services.pullRequestsFor },
          params.all === true ? undefined : project,
        )
        return { due }
      }
      case "bot.run.start": {
        const bot = await visible(id())
        const trigger: BotTrigger["kind"] =
          params.trigger === undefined
            ? "manual"
            : params.trigger === "manual" ||
                params.trigger === "schedule" ||
                params.trigger === "github-issue-opened" ||
                params.trigger === "pr-opened" ||
                params.trigger === "pr-review-requested" ||
                params.trigger === "webhook"
              ? params.trigger
              : invalid("trigger must be manual, schedule, github-issue-opened, pr-opened, pr-review-requested or webhook")
        const [issue] = params.issue === undefined ? [] : botIssueRef(params.issue)
        if (params.issue !== undefined && issue === undefined) invalid("issue must name an issue number")
        const [pr] = params.pr === undefined ? [] : pullRequestRef(params.pr)
        if (params.pr !== undefined && pr === undefined) invalid("pr must name a pull request number")
        const input =
          params.input === undefined
            ? undefined
            : typeof params.input === "string" && params.input.length <= 16_384 && !params.input.includes("\0")
              ? params.input
              : invalid("input must be text up to 16384 characters")
        return await services.botRuns.start(bot.id, {
          kind: trigger,
          ...(issue === undefined ? {} : { issue }),
          ...(pr === undefined ? {} : { pr }),
          ...(input === undefined ? {} : { input }),
        })
      }
      case "bot.run.status":
        return services.botRuns.status(runId())
      case "bot.run.list":
        return { runs: services.botRuns.list() }
      default:
        return await services.botRuns.stop(runId())
    }
  } catch (error) {
    if (error instanceof SetupError) throw new ControlRpcError(`CONTROL_${error.code}`, error.code === "SETUP_NOT_FOUND" ? 404 : error.code === "SETUP_UNTRUSTED" ? 409 : 400, error.message)
    if (!(error instanceof BotError)) throw error
    const status =
      error.code === "BOT_INVALID"
        ? 400
        : error.code === "BOT_NOT_FOUND" || error.code === "BOT_RUN_NOT_FOUND"
          ? 404
          : error.code === "BOT_RATE_LIMITED"
            ? 429
            : error.code === "BOT_STORE_FAILED"
              ? 500
              : 409
    throw new ControlRpcError(`CONTROL_${error.code}`, status, error.message)
  }
}

const MAX_RECALL_QUERY = 20_000

/** Appends pinned standing rules and what the message recalls; a memory failure never stops the message. */
export async function withRecall(memory: MemoryService, input: RunrailControlInput): Promise<RunrailControlInput> {
  const text = typeof input === "string" ? input : input.text
  try {
    const label = (hit: { readonly scope: string; readonly source: { readonly kind: string; readonly id?: string; readonly ref?: string } }) => memoryLabel(memory.scopeName(hit.scope), hit.source)
    const pinned = memory.pinned(memory.scopes(undefined), 20)
    const pBlock = pinnedBlock(pinned, label)
    const rBlock = recallBlock(await memory.recallForMessage(text.slice(0, MAX_RECALL_QUERY), 4_000, pinned.length === 0 ? undefined : { excludeIds: pinned.map((m) => m.id) }), label)
    const block = `${pBlock}${rBlock}`
    if (block.length === 0) return input
    return typeof input === "string" ? `${text}${block}` : { ...input, text: `${text}${block}` }
  } catch {
    return input
  }
}

const VALID_SOURCE_KINDS = new Set(["manual", "suggested", "folder", "github", "feed"])
function parseSourceKinds(value: unknown, field: string): readonly ("manual" | "suggested" | "folder" | "github" | "feed")[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length === 0 || value.length > 5 || value.some((item) => typeof item !== "string" || !VALID_SOURCE_KINDS.has(item))) invalid(`${field} must list valid source kinds`)
  return value as readonly ("manual" | "suggested" | "folder" | "github" | "feed")[]
}

/** Memory: `project` and `person` scopes, recall, edits, the provider, and sources. */
export async function memoryRpc(memory: MemoryService, method: string, params: Record<string, unknown>): Promise<unknown> {
  const id = (): string => (typeof params.id === "string" && params.id.length <= 80 ? params.id : invalid("id is required"))
  // Scopes go out by name; another project's memories are never listed here.
  const named = <T extends { readonly scope: string }>(item: T): T & { readonly scope: string } => ({ ...item, scope: memory.scopeName(item.scope) })
  try {
    switch (method) {
      case "memory.status":
        return await memory.status()
      case "memory.recall": {
        const query = params.query
        if (typeof query !== "string" || query.length > MAX_RECALL_QUERY) invalid(`query must be text up to ${String(MAX_RECALL_QUERY)} characters`)
        const includeThirdParty = params.includeThirdParty !== false
        const excludeIds = Array.isArray(params.excludeIds) ? params.excludeIds.filter((item): item is string => typeof item === "string" && item.length <= 80) : undefined
        const excludeSources = includeThirdParty ? undefined : (["github", "feed"] as const)
        const recallOptions = excludeSources === undefined && (excludeIds === undefined || excludeIds.length === 0) ? undefined : { ...(excludeSources === undefined ? {} : { excludeSources }), ...(excludeIds === undefined || excludeIds.length === 0 ? {} : { excludeIds }) }
        const result = await memory.recall(query, memory.scopes(params.scopes), parseOptionalBound(params.limit, 1, 10, "limit") ?? 3, recallOptions)
        let attachRank = 0
        const hits = result.hits.map((hit) => {
          const thirdParty = hit.source.kind === "github" || hit.source.kind === "feed"
          const wouldAttach = !thirdParty && attachRank < 3
          if (wouldAttach) attachRank += 1
          return { ...named(hit), wouldAttach }
        })
        return { ...result, hits }
      }
      case "memory.add": {
        const kind = params.source === undefined || params.source === "manual" ? "manual" : params.source === "suggested" ? "suggested" : invalid("source must be manual or suggested")
        const pinned = params.pinned === undefined ? undefined : typeof params.pinned === "boolean" ? params.pinned : invalid("pinned must be true or false")
        return named(await (await memory.provider()).add({ scope: memory.scope(params.scope), text: typeof params.text === "string" ? params.text : "", source: { kind }, ...(pinned === undefined ? {} : { pinned }) }))
      }
      case "memory.update": {
        const targetId = id()
        const pinned = params.pinned === undefined ? undefined : typeof params.pinned === "boolean" ? params.pinned : invalid("pinned must be true or false")
        if (params.text === undefined && pinned !== undefined) return named(await memory.local.setPinned(targetId, pinned))
        return named(await (await memory.provider()).update(targetId, typeof params.text === "string" ? params.text : "", pinned))
      }
      case "memory.forget":
        return { forgotten: await (await memory.provider()).forget(id()) }
      case "memory.list": {
        const scopes = params.scopes !== undefined ? memory.scopes(params.scopes) : params.scope === undefined ? memory.scopes(undefined) : [memory.scope(params.scope)]
        const query = params.query === undefined ? undefined : typeof params.query === "string" && params.query.length <= 500 ? params.query : invalid("query must be text up to 500 characters")
        const sourceId = params.sourceId === undefined ? undefined : typeof params.sourceId === "string" && params.sourceId.length <= 80 ? params.sourceId : invalid("sourceId is invalid")
        const sourceKinds = parseSourceKinds(params.sourceKinds, "sourceKinds")
        const excludeSources = parseSourceKinds(params.excludeSources, "excludeSources")
        const pinned = params.pinned === undefined ? undefined : typeof params.pinned === "boolean" ? params.pinned : invalid("pinned must be true or false")
        const before = parseOptionalBound(params.before, 0, Number.MAX_SAFE_INTEGER, "before")
        const offset = parseOptionalBound(params.offset, 0, 50_000, "offset")
        const filter = {
          scopes,
          ...(query === undefined ? {} : { query }),
          ...(sourceId === undefined ? {} : { sourceId }),
          ...(sourceKinds === undefined ? {} : { sourceKinds }),
          ...(excludeSources === undefined ? {} : { excludeSources }),
          ...(pinned === undefined ? {} : { pinned }),
          ...(before === undefined ? {} : { before }),
        }
        // Sources always live locally, so their entries are read there whatever the provider.
        const provider = sourceId === undefined ? await memory.provider() : memory.local
        const listed = await provider.list({ ...filter, limit: parseOptionalBound(params.limit, 1, 500, "limit") ?? 100, ...(offset === undefined ? {} : { offset }) })
        const total = provider === memory.local ? memory.local.count(filter) : listed.length
        return { memories: listed.map(named), total }
      }
      case "memory.settings.get":
        return await memory.settings()
      case "memory.settings.set":
        return await memory.saveSettings(params)
      case "memory.source.list":
        return { sources: (await memory.sources.list(memory.scopes(undefined))).map(named) }
      case "memory.source.add":
        return named(await memory.sources.add({ kind: params.kind, scope: memory.scope(params.scope), target: params.target, name: params.name }))
      case "memory.source.remove":
        return await memory.sources.remove(id())
      default:
        return named(await memory.sources.sync(id()))
    }
  } catch (error) {
    if (!(error instanceof MemoryError)) throw error
    const status = error.code === "MEMORY_INVALID" ? 400 : error.code === "MEMORY_NOT_FOUND" ? 404 : error.code === "MEMORY_LIMIT" ? 429 : error.code === "MEMORY_UNAVAILABLE" ? 503 : error.code === "MEMORY_SOURCE_FAILED" ? 502 : 500
    throw new ControlRpcError(`CONTROL_${error.code}`, status, error.message)
  }
}

const MAX_EVAL_SETUPS = 4

/** Evals: cases mined from this project's history, suites of them, and runs of setups against a suite. */
export async function evalRpc(services: ControlServices, root: string, method: string, params: Record<string, unknown>): Promise<unknown> {
  const runId = (): string => (typeof params.runId === "string" && params.runId.length <= 80 ? params.runId : invalid("runId is required"))
  const check = (): string => {
    const value = params.check
    if (typeof value !== "string" || value.trim().length === 0 || value.length > MAX_CHECK_COMMAND || value.includes("\0")) invalid(`check must be a command up to ${String(MAX_CHECK_COMMAND)} characters`)
    return value.trim()
  }
  try {
    switch (method) {
      case "eval.mine": {
        const limit = parseOptionalBound(params.limit, 1, 50, "limit") ?? 20
        const scan = parseOptionalBound(params.scan, 1, 2_000, "scan") ?? 500
        const since = params.since === undefined ? undefined : typeof params.since === "string" && /^\d{4}-\d{2}-\d{2}$/.test(params.since) ? params.since : invalid("since must be a date like 2026-01-31")
        const candidates = await mineCandidates({ root, limit, scan, ...(since === undefined ? {} : { since }) })
        return { candidates }
      }
      case "eval.validate": {
        const command = check()
        // A one-case suite checks the case's shape the way a saved suite would.
        const [item] = parseSuite({ check: command, cases: [params.case] }, "validate").cases
        if (item === undefined) invalid("case is required")
        const id = `eval-check-${randomUUID()}`
        const verdict = await validateCase(item, { root, check: command, run: (input) => services.checks.run({ id, cwd: input.cwd, command: input.command, timeoutMs: CHECK_DEFAULT_TIMEOUT_MS }) })
        return { id: item.id, verdict }
      }
      case "eval.suites":
        return await services.suites.list()
      case "eval.suite.get":
        return await services.suites.get(typeof params.name === "string" ? params.name : invalid("name is required"))
      case "eval.suite.save": {
        const suite = typeof params.suite === "object" && params.suite !== null && !Array.isArray(params.suite) ? (params.suite as Record<string, unknown>) : invalid("suite is required")
        return await services.suites.save(parseSuite(suite, typeof suite.name === "string" ? suite.name : invalid("suite.name is required")))
      }
      case "eval.run": {
        const suite = await services.suites.get(typeof params.suite === "string" ? params.suite : invalid("suite is required"))
        const setupIds = params.setupIds === undefined ? [] : params.setupIds
        const workflowIds = params.workflowIds === undefined ? [] : params.workflowIds
        if (!Array.isArray(setupIds) || !Array.isArray(workflowIds)) invalid("setupIds and workflowIds must be lists of ids")
        const totalIds = setupIds.length + workflowIds.length
        if (totalIds === 0 || totalIds > MAX_EVAL_SETUPS || new Set([...setupIds, ...workflowIds]).size !== totalIds) invalid(`setupIds and workflowIds must list 1 to ${String(MAX_EVAL_SETUPS)} different candidates`)
        const setups = []
        for (const id of setupIds) setups.push(await services.setups.runnable(typeof id === "string" ? id : invalid("setupIds must be setup ids")))
        const workflows: Workflow[] = []
        if (workflowIds.length > 0) {
          const project = await resolveProjectKey(root)
          for (const id of workflowIds) {
            const wf = await services.workflows.get(typeof id === "string" ? id : invalid("workflowIds must be workflow ids"), project)
            if (wf.state === "proposed") throw new WorkflowError("WORKFLOW_PROPOSED", "approve a proposed workflow before evaluating it")
            if (!isWorkflowEvalEligible(wf)) invalid(`workflow "${wf.name}" is not eligible for evals`)
            workflows.push(wf)
          }
        }
        const only = params.cases
        if (only !== undefined && (!Array.isArray(only) || only.length === 0 || only.length > MAX_CASES || !only.every((id) => typeof id === "string"))) invalid("cases must list case ids")
        const cases = only === undefined ? suite.cases : suite.cases.filter((item) => (only as string[]).includes(item.id))
        if (cases.length === 0) invalid("none of those cases are in the suite")
        return services.evalRuns.start({
          suite: { ...suite, cases },
          setups,
          ...(workflows.length === 0 ? {} : { workflows }),
          repeats: parseOptionalBound(params.repeats, 1, 5, "repeats") ?? 1,
          parallel: parseOptionalBound(params.parallel, 1, 4, "parallel") ?? 1,
          maxMinutes: parseOptionalBound(params.maxMinutes, 1, 1_440, "maxMinutes") ?? 120,
        })
      }
      case "eval.status":
        return services.evalRuns.status(runId())
      case "eval.list":
        return { runs: await services.evalRuns.list() }
      default:
        return await services.evalRuns.stop(runId())
    }
  } catch (error) {
    if (error instanceof SetupError) throw new ControlRpcError(`CONTROL_${error.code}`, error.code === "SETUP_NOT_FOUND" ? 404 : error.code === "SETUP_UNTRUSTED" ? 409 : 400, error.message)
    if (error instanceof WorkflowError) throw new ControlRpcError(`CONTROL_${error.code}`, error.code === "WORKFLOW_NOT_FOUND" ? 404 : error.code === "WORKFLOW_PROPOSED" ? 409 : 400, error.message)
    if (!(error instanceof EvalError)) throw error
    const status = error.code === "EVAL_INVALID" ? 400 : error.code === "EVAL_NOT_FOUND" || error.code === "EVAL_RUN_NOT_FOUND" ? 404 : error.code === "EVAL_LIMIT" ? 429 : 500
    throw new ControlRpcError(`CONTROL_${error.code}`, status, error.message)
  }
}

const CHECK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const MAX_CHECK_COMMAND = 4_000

export function checkId(value: unknown): string {
  if (typeof value !== "string" || !CHECK_ID.test(value)) invalid("id must be 1-64 letters, digits, dots, dashes or underscores")
  return value
}

/** The person typed the command, so it runs as given; only in a worktree of this project. */
export async function runCheck(services: ControlServices, params: Record<string, unknown>): Promise<unknown> {
  const id = checkId(params.id)
  const worktree = parseWorktreeId(params.worktree)
  const command = params.command
  if (typeof command !== "string" || command.trim().length === 0 || command.length > MAX_CHECK_COMMAND || command.includes("\0")) invalid(`command must be text up to ${String(MAX_CHECK_COMMAND)} characters`)
  const timeoutMs = parseOptionalBound(params.timeoutMs, 1_000, CHECK_MAX_TIMEOUT_MS, "timeoutMs") ?? CHECK_DEFAULT_TIMEOUT_MS
  const target = (await services.worktrees.list()).find((entry) => entry.id === worktree)
  if (target === undefined) throw new ControlRpcError("CONTROL_CHECK_NOT_A_WORKTREE", 404, "no worktree of this project has that id")
  try {
    return await services.checks.run({ id, cwd: target.cwd, command, timeoutMs })
  } catch (error) {
    if (!(error instanceof CheckError)) throw error
    const status = error.code === "CHECK_LIMIT" ? 429 : error.code === "CHECK_START_FAILED" ? 500 : 409
    throw new ControlRpcError(`CONTROL_${error.code}`, status, error.message)
  }
}


function webhookInput(value: unknown, trigger: string): string {
  if (trigger !== "webhook") return invalid("input comes only with a webhook trigger")
  if (typeof value !== "string" || value.length > MAX_WEBHOOK_INPUT) return invalid(`input must be text of up to ${String(MAX_WEBHOOK_INPUT)} characters`)
  return value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ")
}


/** Maps gh's failure kinds to stable codes; gh's own words never leave. */
