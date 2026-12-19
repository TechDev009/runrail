import { parseSetupRole, type SetupRole } from "../setups/schema.ts"
import { parseSchedule, type WorkflowSchedule } from "../workflows/schema.ts"

/**
 * Bots: local-first persistent agents with their own persona (`SOUL.md`), isolated
 * `bot:<id>` memory scope, trigger, execution budget, and bounded run history.
 * Bots never bypass approvals, policy, evidence, or budgets.
 */

export type BotState = "on" | "off"

export type BotWhere = "worktree" | "checkout"

export type BotTrigger =
  | { readonly kind: "manual" }
  | { readonly kind: "schedule"; readonly schedule: WorkflowSchedule }
  /** A new issue is opened in the project's repository, optionally matching any listed label. */
  | { readonly kind: "github-issue-opened"; readonly labels?: readonly string[] }
  /** A pull request is opened in the project's repository. */
  | { readonly kind: "pr-opened" }
  /** A pull request requests the person's review. */
  | { readonly kind: "pr-review-requested" }
  /** A call to the bot's local/tailnet webhook link. */
  | { readonly kind: "webhook" }

export interface BotBudget {
  readonly maxMinutes: number
  readonly maxRunsPerHour: number
}

export interface BotDefinition {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly state: BotState
  readonly trigger: BotTrigger
  readonly role: SetupRole
  readonly where: BotWhere
  readonly readOnly?: true
  readonly budget: BotBudget
  /** The project key (`projectKey`) this bot belongs to, if scoped to a repository. */
  readonly project?: string
  /** The project root folder when last saved, if scoped to a repository. */
  readonly root?: string
}

export type BotRunState = "running" | "waiting" | "succeeded" | "failed" | "stopped"

export interface BotRunRecord {
  readonly runId: string
  readonly trigger: BotTrigger["kind"]
  /** Optional external reference such as an issue or PR number. */
  readonly ref?: string
  readonly state: BotRunState
  readonly startedAt: number
  readonly endedAt?: number
  /** Error code only, never raw messages or tokens. */
  readonly error?: string
}

export interface BotWatch {
  readonly polledAt: number
  readonly seen: readonly number[]
  readonly fired?: readonly number[]
}

export interface BotIssueRef {
  readonly number: number
  readonly title?: string
  readonly url?: string
  readonly author?: string
  readonly labels?: readonly string[]
  readonly body?: string
}

export interface StoredBot extends BotDefinition {
  readonly memoryScope: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly enabledAt?: number
  readonly firedAt?: number
  readonly watch?: BotWatch
  readonly runs: readonly BotRunRecord[]
}

export interface BotTemplate {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly trigger: BotTrigger
  readonly role: SetupRole
  readonly where: BotWhere
  readonly readOnly?: true
  readonly budget: BotBudget
  readonly soul: string
}

export class BotError extends Error {
  constructor(
    readonly code:
      | "BOT_INVALID"
      | "BOT_NOT_FOUND"
      | "BOT_EXISTS"
      | "BOT_RUNNING"
      | "BOT_RUN_NOT_FOUND"
      | "BOT_RATE_LIMITED"
      | "BOT_STORE_FAILED",
    message: string,
  ) {
    super(message)
    this.name = "BotError"
  }
}

/**
 * Strict filesystem-safe and memory-scope-safe bot identifier.
 * No dots, slashes, or leading dashes so `<dir>/<id>` and `bot:<id>` can never traverse or collide.
 */
export const BOT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
export const MAX_BOTS = 64
export const MAX_SOUL_CHARS = 16_000
export const MAX_BOT_LABELS = 10
export const MAX_BOT_LABEL_CHARS = 64
export const MAX_BOT_RUNS_KEPT = 30
export const DEFAULT_BOT_MAX_MINUTES = 30
export const DEFAULT_BOT_MAX_RUNS_PER_HOUR = 6
export const BOT_POLL_MS = 5 * 60_000
export const MAX_BOT_RUNS_PER_POLL = 3

export function botMemoryScope(id: string): string {
  if (!BOT_ID.test(id)) invalid("bot.id must be 1-64 letters, digits, dashes or underscores")
  return `bot:${id}`
}

function invalid(message: string): never {
  throw new BotError("BOT_INVALID", message)
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(`${what} must be an object`)
  return value as Record<string, unknown>
}

function text(value: unknown, what: string, max: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max || value.includes("\0")) {
    invalid(`${what} must be text up to ${String(max)} characters`)
  }
  return value.trim()
}

function line(value: unknown, what: string, max: number): string {
  const result = text(value, what, max)
  if (/[\r\n\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(result)) invalid(`${what} must be a single line without control characters`)
  return result
}

function whole(value: unknown, min: number, max: number, what: string, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    invalid(`${what} must be a whole number from ${String(min)} to ${String(max)}`)
  }
  return value
}

function parseLabels(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > MAX_BOT_LABELS) {
    invalid(`trigger.labels must be a list of at most ${String(MAX_BOT_LABELS)} labels`)
  }
  const seen = new Set<string>()
  for (const raw of value) {
    const label = line(raw, "trigger.labels[]", MAX_BOT_LABEL_CHARS)
    if (label.startsWith("-")) invalid("trigger.labels[] cannot start with a dash")
    seen.add(label)
  }
  return seen.size === 0 ? undefined : [...seen]
}

export function parseBotTrigger(value: unknown): BotTrigger {
  const item = record(value ?? { kind: "manual" }, "bot.trigger")
  switch (item.kind) {
    case "manual":
    case "pr-opened":
    case "pr-review-requested":
    case "webhook":
      return { kind: item.kind }
    case "schedule":
      try {
        return { kind: "schedule", schedule: parseSchedule(item.schedule, "bot.trigger.schedule") }
      } catch (error) {
        return invalid(error instanceof Error ? error.message : "bot.trigger.schedule is invalid")
      }
    case "github-issue-opened": {
      const labels = parseLabels(item.labels)
      return labels === undefined ? { kind: "github-issue-opened" } : { kind: "github-issue-opened", labels }
    }
    default:
      return invalid("bot.trigger.kind must be manual, schedule, github-issue-opened, pr-opened, pr-review-requested or webhook")
  }
}

export function parseBotSoul(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_SOUL_CHARS || value.includes("\0")) {
    invalid(`SOUL.md must be text up to ${String(MAX_SOUL_CHARS)} characters`)
  }
  return value
}

export function parseBotBudget(value: unknown): BotBudget {
  const item = record(value ?? {}, "bot.budget")
  return {
    maxMinutes: whole(item.maxMinutes, 1, 240, "bot.budget.maxMinutes", DEFAULT_BOT_MAX_MINUTES),
    maxRunsPerHour: whole(item.maxRunsPerHour, 1, 60, "bot.budget.maxRunsPerHour", DEFAULT_BOT_MAX_RUNS_PER_HOUR),
  }
}

function parseRole(value: unknown): SetupRole {
  try {
    return parseSetupRole(value ?? { route: "native" }, "bot.role")
  } catch (error) {
    return invalid(error instanceof Error ? error.message : "bot.role is invalid")
  }
}

export function parseBot(value: unknown): BotDefinition {
  const item = record(value, "bot")
  const id = typeof item.id === "string" && BOT_ID.test(item.id) ? item.id : invalid("bot.id must be 1-64 letters, digits, dashes or underscores")
  const name = line(item.name, "bot.name", 80)
  const description = item.description === undefined ? undefined : text(item.description, "bot.description", 500)
  const state = item.state === undefined ? "off" : item.state === "on" || item.state === "off" ? item.state : invalid("bot.state must be on or off")
  const where: BotWhere = item.where === undefined || item.where === "worktree" ? "worktree" : item.where === "checkout" ? "checkout" : invalid("bot.where must be worktree or checkout")
  if (item.readOnly !== undefined && typeof item.readOnly !== "boolean") invalid("bot.readOnly must be true or false")
  const project = item.project === undefined ? undefined : line(item.project, "bot.project", 256)
  const root = item.root === undefined ? undefined : line(item.root, "bot.root", 1_024)
  return {
    id,
    name,
    ...(description === undefined ? {} : { description }),
    state,
    trigger: parseBotTrigger(item.trigger),
    role: parseRole(item.role),
    where,
    ...(item.readOnly === true ? { readOnly: true as const } : {}),
    budget: parseBotBudget(item.budget),
    ...(project === undefined ? {} : { project }),
    ...(root === undefined ? {} : { root }),
  }
}

export function parseBotRunRecord(value: unknown): BotRunRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const item = value as Record<string, unknown>
  if (typeof item.runId !== "string" || item.runId.length === 0 || item.runId.length > 128) return undefined
  const trigger = item.trigger
  if (trigger !== "manual" && trigger !== "schedule" && trigger !== "github-issue-opened" && trigger !== "pr-opened" && trigger !== "pr-review-requested" && trigger !== "webhook") {
    return undefined
  }
  const state = item.state
  if (state !== "running" && state !== "waiting" && state !== "succeeded" && state !== "failed" && state !== "stopped") {
    return undefined
  }
  if (typeof item.startedAt !== "number" || !Number.isFinite(item.startedAt)) return undefined
  const endedAt = typeof item.endedAt === "number" && Number.isFinite(item.endedAt) ? item.endedAt : undefined
  const ref = typeof item.ref === "string" && item.ref.length <= 128 && !/[\r\n\0]/.test(item.ref) ? item.ref : undefined
  const error = typeof item.error === "string" && /^[A-Z0-9_]{1,64}$/.test(item.error) ? item.error : undefined
  return {
    runId: item.runId,
    trigger,
    ...(ref === undefined ? {} : { ref }),
    state,
    startedAt: item.startedAt,
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(error === undefined ? {} : { error }),
  }
}

export const BOT_TEMPLATES: readonly BotTemplate[] = [
  {
    id: "issue-triager",
    name: "Issue Triager",
    description: "Reads newly opened GitHub issues, checks the repo for related code, and drafts a triage note with suggested labels.",
    trigger: { kind: "github-issue-opened" },
    role: { route: "native", access: "ask" },
    where: "worktree",
    readOnly: true,
    budget: { maxMinutes: 15, maxRunsPerHour: 6 },
    soul: [
      "# Issue Triager",
      "",
      "You triage newly opened GitHub issues for this repository.",
      "- Summarize the report clearly and identify likely affected files.",
      "- Suggest labels and a concise reproduction checklist.",
      "- Never modify repository files or post comments without explicit approval.",
    ].join("\n"),
  },
  {
    id: "pr-reviewer",
    name: "PR Reviewer",
    description: "Reviews opened or assigned pull requests in a read-only worktree for bugs, security risks, and missing tests.",
    trigger: { kind: "pr-review-requested" },
    role: { route: "native", access: "ask" },
    where: "worktree",
    readOnly: true,
    budget: { maxMinutes: 20, maxRunsPerHour: 4 },
    soul: [
      "# PR Reviewer",
      "",
      "You review pull requests for correctness, security, and maintainability.",
      "- Focus on concrete bugs, edge cases, and missing test coverage.",
      "- Cite exact files and line numbers for every finding.",
      "- Stay read-only and never push commits.",
    ].join("\n"),
  },
  {
    id: "docs-watcher",
    name: "Docs Watcher",
    description: "Checks weekly whether recent changes left README or docs out of sync and proposes focused edits.",
    trigger: { kind: "schedule", schedule: { kind: "weekly", day: 1, hour: 9, minute: 0 } },
    role: { route: "native", access: "ask" },
    where: "worktree",
    budget: { maxMinutes: 30, maxRunsPerHour: 2 },
    soul: [
      "# Docs Watcher",
      "",
      "You keep repository documentation accurate after recent code changes.",
      "- Compare changed public interfaces and CLI flags against docs.",
      "- Keep edits minimal and cite the source lines that changed.",
    ].join("\n"),
  },
]
