import { createHash } from "node:crypto"
import { lstat } from "node:fs/promises"
import { join } from "node:path"
import { readBoundedText as readStream } from "@nifrajs/coding-agent"
import { terminateProcessTree } from "../backend/process-tree.ts"
import { readBoundedText as readFileText } from "../runtime/bounded-read.ts"
import { filteredEnvironment } from "../workspace/policy.ts"

export const WORKTREE_SCRIPT_KINDS = Object.freeze(["setup", "archive"] as const)
export type WorktreeScriptKind = (typeof WORKTREE_SCRIPT_KINDS)[number]

export interface WorktreeScripts {
  readonly setup?: string
  /** Long-running by nature (a dev server); the engine never runs it, a client shows it in a terminal. */
  readonly run?: string
  readonly archive?: string
}

export interface WorktreeScriptsRead {
  readonly scripts: WorktreeScripts
  /** What a person approves. It changes whenever any script's text does, so an edit needs a new approval. */
  readonly hash: string
}

export type WorktreeScriptErrorCode = "SCRIPTS_INVALID" | "SCRIPTS_NOT_FOUND" | "SCRIPTS_NOT_APPROVED"

export class WorktreeScriptError extends Error {
  constructor(readonly code: WorktreeScriptErrorCode, reason: string) {
    super(`worktree scripts: ${reason}`)
    this.name = "WorktreeScriptError"
  }
}

export interface WorktreeScriptResult {
  readonly kind: WorktreeScriptKind
  readonly ok: boolean
  readonly exitCode: number
  readonly timedOut: boolean
  readonly truncated: boolean
  readonly output: string
  readonly durationMs: number
}

const FILE = join(".runrail", "worktree.json")
const MAX_FILE_BYTES = 16 * 1024
const MAX_SCRIPT_CHARS = 4_000
const MAX_OUTPUT_BYTES = 64 * 1024
const DEFAULT_TIMEOUT_MS = 600_000
const MAX_TIMEOUT_MS = 1_800_000
const NAMES = ["setup", "run", "archive"] as const

/**
 * Reads `.runrail/worktree.json` from the project checkout, never from a worktree: a branch a
 * thread is working on cannot change what runs for it. A missing file is no scripts.
 */
export async function readWorktreeScripts(root: string): Promise<WorktreeScriptsRead> {
  const path = join(root, FILE)
  let text: string
  try {
    const entry = await lstat(path)
    if (!entry.isFile()) throw new WorktreeScriptError("SCRIPTS_INVALID", `${FILE} is not a regular file`)
    text = await readFileText(path, MAX_FILE_BYTES, { noFollow: true })
  } catch (error) {
    if (error instanceof WorktreeScriptError) throw error
    if (isMissing(error)) return { scripts: Object.freeze({}), hash: hashOf({}) }
    throw new WorktreeScriptError("SCRIPTS_INVALID", `${FILE} could not be read within ${String(MAX_FILE_BYTES)} bytes`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new WorktreeScriptError("SCRIPTS_INVALID", `${FILE} is not valid JSON`)
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new WorktreeScriptError("SCRIPTS_INVALID", `${FILE} must hold an object`)
  const found: Record<string, string> = {}
  for (const name of NAMES) {
    const value = (parsed as Record<string, unknown>)[name]
    if (value === undefined) continue
    if (typeof value !== "string" || value.trim().length === 0 || value.length > MAX_SCRIPT_CHARS || value.includes("\0"))
      throw new WorktreeScriptError("SCRIPTS_INVALID", `${name} must be a command of 1 to ${String(MAX_SCRIPT_CHARS)} characters`)
    found[name] = value
  }
  return { scripts: Object.freeze(found) as WorktreeScripts, hash: hashOf(found) }
}

function hashOf(scripts: Readonly<Record<string, string>>): string {
  return createHash("sha256").update(JSON.stringify(NAMES.map((name) => scripts[name] ?? null))).digest("hex")
}

export interface WorktreeScriptRun {
  readonly kind: WorktreeScriptKind
  /** The project checkout that holds `.runrail/worktree.json`. */
  readonly root: string
  readonly worktree: { readonly id: string; readonly path: string; readonly cwd: string; readonly branch?: string }
  /** The `hash` the person approved. Anything else, or none, runs nothing. */
  readonly approvedHash: unknown
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

/** Runs one approved script in the worktree, with the policy environment, a time limit, and bounded output. */
export async function runWorktreeScript(input: WorktreeScriptRun): Promise<WorktreeScriptResult> {
  if (!(WORKTREE_SCRIPT_KINDS as readonly string[]).includes(input.kind)) throw new WorktreeScriptError("SCRIPTS_INVALID", "kind must be setup or archive")
  const { scripts, hash } = await readWorktreeScripts(input.root)
  const command = scripts[input.kind]
  if (command === undefined) throw new WorktreeScriptError("SCRIPTS_NOT_FOUND", `no ${input.kind} script is set`)
  if (typeof input.approvedHash !== "string" || input.approvedHash !== hash) throw new WorktreeScriptError("SCRIPTS_NOT_APPROVED", "the scripts changed or were not approved")
  const timeoutMs = Math.min(Math.max(input.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1_000), MAX_TIMEOUT_MS)
  const started = Date.now()
  // Its own process group, so a timeout ends everything the script started.
  const child = Bun.spawn(process.platform === "win32" ? ["cmd.exe", "/d", "/s", "/c", command] : ["/bin/sh", "-c", command], {
    cwd: input.worktree.cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
    env: {
      ...filteredEnvironment(),
      RUNRAIL_ROOT_PATH: input.root,
      RUNRAIL_WORKTREE_PATH: input.worktree.path,
      RUNRAIL_WORKTREE_ID: input.worktree.id,
      ...(input.worktree.branch === undefined ? {} : { RUNRAIL_BRANCH: input.worktree.branch }),
    },
  })
  let timedOut = false
  let stopping: Promise<void> | undefined
  const stop = (): Promise<void> => (stopping ??= terminateProcessTree(child))
  const timer = setTimeout(() => {
    timedOut = true
    void stop()
  }, timeoutMs)
  const abort = (): void => void stop()
  input.signal?.addEventListener("abort", abort, { once: true })
  try {
    const half = MAX_OUTPUT_BYTES / 2
    const reading = Promise.all([readStream(child.stdout, half), readStream(child.stderr, half)])
    const exitCode = await child.exited
    const [stdout, stderr] = await reading
    return {
      kind: input.kind,
      ok: !timedOut && exitCode === 0,
      exitCode,
      timedOut,
      truncated: stdout.truncated || stderr.truncated,
      output: `${stdout.text}${stderr.text}`,
      durationMs: Date.now() - started,
    }
  } finally {
    clearTimeout(timer)
    input.signal?.removeEventListener("abort", abort)
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT"
}
