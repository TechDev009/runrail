import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { ThreadWorktrees } from "../git/worktrees.ts"
import { parseSetup, type Setup } from "../setups/schema.ts"
import { compileWorkflow, parseWorkflow, workflowGraph, type Workflow, type WorkflowGraph } from "../workflows/schema.ts"

/**
 * Thin agent-drivable CLI command dispatcher (Phase 5 + P1).
 *
 * Returns structured JSON for read-only inspection, validation, graph export,
 * worktree management (guarded by `confirm: true`), and allow-listed UI action
 * envelopes for desktop hosts. Never bypasses user approval gates.
 */

export type UiActionRequest =
  | { readonly type: "open_file"; readonly path: string; readonly line?: number }
  | { readonly type: "focus_thread"; readonly threadId: string }
  | { readonly type: "switch_tab"; readonly tab: "chat" | "changes" | "files" | "terminal" | "preview" }
  | { readonly type: "open_quick_open"; readonly query?: string }
  | { readonly type: "open_settings"; readonly section?: string }
  | { readonly type: "toast"; readonly level: "info" | "success" | "error"; readonly message: string }

export type AgentCliCommand =
  | { readonly command: "workflow.validate"; readonly input: unknown }
  | { readonly command: "workflow.graph"; readonly input: unknown }
  | { readonly command: "workflow.compile"; readonly input: unknown }
  | { readonly command: "setup.validate"; readonly input: unknown }
  | { readonly command: "ui.action"; readonly input: unknown }
  | { readonly command: "worktree.list"; readonly input: unknown }
  | { readonly command: "worktree.create"; readonly input: unknown }
  | { readonly command: "worktree.remove"; readonly input: unknown }

export interface AgentCliResult {
  readonly ok: boolean
  readonly command: string
  readonly data?: unknown
  readonly error?: { readonly code: string; readonly message: string }
}

const UI_TABS = new Set(["chat", "changes", "files", "terminal", "preview"])
const TOAST_LEVELS = new Set(["info", "success", "error"])
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function boundedString(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || /[\0-\x1f\x7f]/u.test(value)) {
    throw Object.assign(new Error(`${field} must be a non-empty string up to ${max} chars without control characters`), { code: "CLI_INVALID" })
  }
  return value
}

function optionalString(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined) return undefined
  return boundedString(value, field, max)
}

function requireConfirm(input: Record<string, unknown>, command: string): void {
  if (input.confirm !== true) {
    throw Object.assign(new Error(`${command} requires confirm: true`), { code: "CONFIRM_REQUIRED" })
  }
}

export function parseUiAction(input: unknown): UiActionRequest {
  if (!isRecord(input) || typeof input.type !== "string") {
    throw Object.assign(new Error("ui.action requires an object with a string type"), { code: "UI_ACTION_INVALID" })
  }
  switch (input.type) {
    case "open_file": {
      const path = boundedString(input.path, "path", 4_096)
      if (input.line !== undefined && (typeof input.line !== "number" || !Number.isSafeInteger(input.line) || input.line < 1 || input.line > 10_000_000)) {
        throw Object.assign(new Error("line must be a positive integer"), { code: "UI_ACTION_INVALID" })
      }
      return Object.freeze({ type: "open_file", path, ...(input.line === undefined ? {} : { line: input.line }) })
    }
    case "focus_thread": {
      const threadId = boundedString(input.threadId, "threadId", 128)
      if (!SAFE_ID.test(threadId)) throw Object.assign(new Error("threadId is invalid"), { code: "UI_ACTION_INVALID" })
      return Object.freeze({ type: "focus_thread", threadId })
    }
    case "switch_tab": {
      if (typeof input.tab !== "string" || !UI_TABS.has(input.tab)) {
        throw Object.assign(new Error("tab must be one of chat, changes, files, terminal, preview"), { code: "UI_ACTION_INVALID" })
      }
      return Object.freeze({ type: "switch_tab", tab: input.tab as "chat" | "changes" | "files" | "terminal" | "preview" })
    }
    case "open_quick_open": {
      const query = optionalString(input.query, "query", 200)
      return Object.freeze({ type: "open_quick_open", ...(query === undefined ? {} : { query }) })
    }
    case "open_settings": {
      const section = optionalString(input.section, "section", 64)
      if (section !== undefined && !SAFE_ID.test(section)) throw Object.assign(new Error("section is invalid"), { code: "UI_ACTION_INVALID" })
      return Object.freeze({ type: "open_settings", ...(section === undefined ? {} : { section }) })
    }
    case "toast": {
      if (typeof input.level !== "string" || !TOAST_LEVELS.has(input.level)) {
        throw Object.assign(new Error("toast level must be info, success, or error"), { code: "UI_ACTION_INVALID" })
      }
      const message = boundedString(input.message, "message", 512)
      return Object.freeze({ type: "toast", level: input.level as "info" | "success" | "error", message })
    }
    default:
      throw Object.assign(new Error(`unsupported ui.action type: ${input.type}`), { code: "UI_ACTION_INVALID" })
  }
}

function errorResult(command: string, error: unknown): AgentCliResult {
  const code = error instanceof Error && "code" in error && typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "CLI_INVALID"
  const message = error instanceof Error ? error.message : "command failed"
  return { ok: false, command, error: { code, message } }
}

/** Synchronous dispatcher for pure validation, graph export, and UI action envelopes. */
export function runAgentCliCommand(cmd: AgentCliCommand): AgentCliResult {
  try {
    switch (cmd.command) {
      case "workflow.validate": {
        const workflow: Workflow = parseWorkflow(cmd.input)
        return { ok: true, command: cmd.command, data: { id: workflow.id, name: workflow.name, steps: workflow.steps.length, readOnly: workflow.readOnly === true } }
      }
      case "workflow.graph": {
        const workflow: Workflow = parseWorkflow(cmd.input)
        const graph: WorkflowGraph = workflowGraph(workflow)
        return { ok: true, command: cmd.command, data: graph }
      }
      case "workflow.compile": {
        const workflow: Workflow = parseWorkflow(cmd.input)
        return { ok: true, command: cmd.command, data: compileWorkflow(workflow) }
      }
      case "setup.validate": {
        const setup: Setup = parseSetup(cmd.input)
        return {
          ok: true,
          command: cmd.command,
          data: {
            id: setup.id,
            name: setup.name,
            councilSeats: setup.roles.council?.length ?? 0,
            hasSynthesizer: setup.roles.synthesizer !== undefined,
          },
        }
      }
      case "ui.action": {
        const action = parseUiAction(cmd.input)
        return { ok: true, command: cmd.command, data: { action, dispatched: false, protocol: "runrail.ui-action.v1" } }
      }
      case "worktree.list":
      case "worktree.create":
      case "worktree.remove":
        return {
          ok: false,
          command: cmd.command,
          error: { code: "ASYNC_REQUIRED", message: `${cmd.command} requires runAgentCliCommandAsync` },
        }
    }
  } catch (error) {
    return errorResult(cmd.command, error)
  }
}

function worktreesFromInput(input: Record<string, unknown>): ThreadWorktrees {
  const cwd = resolve(boundedString(input.cwd, "cwd", 4_096))
  const baseDir = resolve(optionalString(input.baseDir, "baseDir", 4_096) ?? join(homedir(), ".runrail", "worktrees"))
  return new ThreadWorktrees({ root: cwd, baseDir })
}

/** Async dispatcher covering all sync commands plus `worktree.list`, `worktree.create`, and `worktree.remove`. */
export async function runAgentCliCommandAsync(cmd: AgentCliCommand): Promise<AgentCliResult> {
  if (
    cmd.command !== "worktree.list" &&
    cmd.command !== "worktree.create" &&
    cmd.command !== "worktree.remove"
  ) {
    return runAgentCliCommand(cmd)
  }
  try {
    if (!isRecord(cmd.input)) throw Object.assign(new Error(`${cmd.command} requires an object input`), { code: "CLI_INVALID" })
    const worktrees = worktreesFromInput(cmd.input)
    if (cmd.command === "worktree.list") {
      const items = await worktrees.list()
      return { ok: true, command: cmd.command, data: { worktrees: items } }
    }
    if (cmd.command === "worktree.create") {
      requireConfirm(cmd.input, cmd.command)
      const id = boundedString(cmd.input.id, "id", 64)
      const revision = optionalString(cmd.input.revision, "revision", 256)
      const branch = optionalString(cmd.input.branch, "branch", 200)
      const created = await worktrees.create({
        id,
        ...(revision === undefined ? {} : { revision }),
        ...(branch === undefined ? {} : { branch }),
      })
      return { ok: true, command: cmd.command, data: created }
    }
    requireConfirm(cmd.input, cmd.command)
    const id = boundedString(cmd.input.id, "id", 64)
    const force = cmd.input.force === true
    const deleteBranch = cmd.input.deleteBranch === true
    const removed = await worktrees.remove(id, force, deleteBranch)
    return { ok: true, command: cmd.command, data: removed }
  } catch (error) {
    return errorResult(cmd.command, error)
  }
}
