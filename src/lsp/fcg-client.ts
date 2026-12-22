import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"
import { resolve } from "node:path"
import type {
  CodeModeFcgAuditOptions,
  CodeModeFcgClonesOptions,
  CodeModeFcgConflictsOptions,
  CodeModeFcgCyclesOptions,
  CodeModeFcgDeadOptions,
  CodeModeFcgDiffOptions,
  CodeModeFcgEditBatchResult,
  CodeModeFcgEditOp,
  CodeModeFcgExploreResult,
  CodeModeFcgFindOptions,
  CodeModeFcgFindResult,
  CodeModeFcgImpactOptions,
  CodeModeFcgImpactResult,
  CodeModeFcgOutlineOptions,
  CodeModeFcgOverlapOptions,
  CodeModeFcgPlanOptions,
  CodeModeFcgQueryOptions,
  CodeModeFcgRefsOptions,
  CodeModeFcgReviewOptions,
  CodeModeFcgSliceOptions,
  CodeModeHostHandlers,
} from "../codemode/sdk.ts"
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  FcgLspClient,
  MAX_FRAME_BYTES,
  buildScrubbedFcgLspEnv,
  createLspCodeModeHandlers,
  resolveFcgBinary,
} from "./fcg-lsp-client.ts"

export interface FcgCliClientOptions {
  readonly root: string
  readonly fcgBin?: string
  readonly requestTimeoutMs?: number
  readonly maxOutputBytes?: number
  readonly env?: NodeJS.ProcessEnv
  /** Skip filesystem freshness walk when an index already exists (`--no-sync`). Defaults to `true`. */
  readonly noSync?: boolean
}

interface RawFcgFindHit {
  readonly kind?: string
  readonly path?: string
  readonly line?: number
  readonly label?: string
  readonly symbol?: string
  readonly column?: number
}

interface RawFcgImpactHit {
  readonly file_path?: string
  readonly line_start?: number
  readonly symbol?: string
  readonly is_test?: boolean
}

interface RawFcgSliceEntry {
  readonly content?: string
}

interface RawFcgTraceStep {
  readonly symbol?: string
  readonly file_path?: string
  readonly line_start?: number
}

interface RawFcgTracePath {
  readonly steps?: readonly RawFcgTraceStep[]
}

interface RawFcgTraceResponse {
  readonly paths?: readonly RawFcgTracePath[]
}

interface RawFcgAffectedHit {
  readonly file_path?: string
}

interface RawFcgAffectedResponse {
  readonly changed_files?: readonly string[]
  readonly direct?: readonly RawFcgAffectedHit[]
  readonly transitive?: readonly RawFcgAffectedHit[]
}

interface RawFcgEditBatchFile {
  readonly path?: string
  readonly diff?: string
}

interface RawFcgEditBatchResponse {
  readonly applied?: boolean
  readonly total_ops?: number
  readonly files?: readonly RawFcgEditBatchFile[]
  readonly diagnostics?: readonly { readonly path?: string; readonly line?: number; readonly severity?: string; readonly message?: string }[]
}

interface PendingMcpRequest {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly cleanup?: () => void
}

interface McpJsonRpcResponse {
  readonly id?: number
  readonly result?: { readonly content?: readonly { readonly text?: string }[] }
  readonly error?: { readonly message?: string }
}

/**
 * Lazy persistent `fcg mcp <root>` stdio worker shared across the 4-tool default MCP surface
 * (`fcg_find`, `fcg_explore`, `fcg_impact` including `trace:`/`plan:`, and `fcg_slice` including `outline:`)
 * to avoid per-call process spawn and graph-index reload overhead while retaining session deduplication.
 */
class FcgMcpWorker {
  private readonly fcgBin: string
  private readonly canonicalRoot: string
  private readonly scrubbedEnv: Record<string, string>
  private readonly requestTimeoutMs: number
  private readonly maxOutputBytes: number

  private proc: ChildProcess | undefined
  private startPromise: Promise<void> | undefined
  private initialized = false
  private closed = false
  private nextId = 1
  private readonly pending = new Map<number, PendingMcpRequest>()

  constructor(
    fcgBin: string,
    canonicalRoot: string,
    scrubbedEnv: Record<string, string>,
    requestTimeoutMs: number,
    maxOutputBytes: number,
  ) {
    this.fcgBin = fcgBin
    this.canonicalRoot = canonicalRoot
    this.scrubbedEnv = scrubbedEnv
    this.requestTimeoutMs = requestTimeoutMs
    this.maxOutputBytes = maxOutputBytes
  }

  private async ensureStarted(signal?: AbortSignal): Promise<void> {
    if (this.closed) {
      throw new Error("FCG_MCP_CLOSED: worker has been shut down")
    }
    if (signal?.aborted) {
      throw new Error("FCG_ABORTED: request aborted before start")
    }
    if (this.proc && this.initialized) {
      return
    }
    if (!this.startPromise) {
      this.startPromise = (async () => {
        const proc = spawn(this.fcgBin, ["mcp", "--allow-analysis", this.canonicalRoot], {
          cwd: this.canonicalRoot,
          env: this.scrubbedEnv,
          stdio: ["pipe", "pipe", "ignore"],
        })
        this.proc = proc
        this.attachListeners(proc)
        try {
          await this.sendRaw(
            "initialize",
            {
              protocolVersion: "2024-11-05",
              capabilities: {},
              clientInfo: { name: "runrail", version: "1.0" },
            },
            proc,
          )
          this.writeNotification("notifications/initialized", proc)
          this.initialized = true
        } catch (error) {
          if (this.proc === proc) {
            this.proc = undefined
            this.initialized = false
          }
          try {
            proc.kill("SIGKILL")
          } catch {
            // Ignore already exited process
          }
          throw error
        }
      })().finally(() => {
        this.startPromise = undefined
      })
    }
    if (!signal) {
      await this.startPromise
      return
    }
    await raceSignal(this.startPromise, signal, "FCG_ABORTED: worker startup aborted")
  }

  private attachListeners(proc: ChildProcess): void {
    let buffer = ""
    let bufferedBytes = 0
    proc.stdout?.on("data", (chunk: Buffer) => {
      bufferedBytes += chunk.byteLength
      if (bufferedBytes > this.maxOutputBytes && !chunk.includes(0x0a)) {
        this.failAllPending(new Error(`FCG_OUTPUT_TOO_LARGE: response exceeded ${this.maxOutputBytes} bytes`))
        proc.kill("SIGKILL")
        return
      }
      buffer += chunk.toString("utf8")
      for (;;) {
        const nl = buffer.indexOf("\n")
        if (nl < 0) {
          if (Buffer.byteLength(buffer, "utf8") > this.maxOutputBytes) {
            this.failAllPending(new Error(`FCG_OUTPUT_TOO_LARGE: response exceeded ${this.maxOutputBytes} bytes`))
            proc.kill("SIGKILL")
            return
          }
          break
        }
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        bufferedBytes = Buffer.byteLength(buffer, "utf8")
        if (line.length === 0) continue
        if (Buffer.byteLength(line, "utf8") > this.maxOutputBytes) {
          this.failAllPending(new Error(`FCG_OUTPUT_TOO_LARGE: response exceeded ${this.maxOutputBytes} bytes`))
          proc.kill("SIGKILL")
          return
        }
        this.handleLine(line)
      }
    })
    proc.stdin?.on("error", () => undefined)
    proc.on("error", (err) => {
      if (this.proc === proc) {
        this.proc = undefined
        this.initialized = false
      }
      this.failAllPending(new Error(`FCG_SPAWN_FAILED: ${err.message}`))
    })
    proc.on("close", () => {
      if (this.proc === proc) {
        this.proc = undefined
        this.initialized = false
      }
      this.failAllPending(new Error("FCG_MCP_EOF: fcg mcp exited unexpectedly"))
    })
  }

  private handleLine(line: string): void {
    let parsed: McpJsonRpcResponse
    try {
      parsed = JSON.parse(line) as McpJsonRpcResponse
    } catch {
      return
    }
    if (typeof parsed.id !== "number") return
    const entry = this.pending.get(parsed.id)
    if (!entry) return
    this.pending.delete(parsed.id)
    clearTimeout(entry.timer)
    entry.cleanup?.()
    if (parsed.error) {
      entry.reject(new Error(`FCG_RPC_ERROR: ${parsed.error.message ?? "unknown error"}`))
    } else {
      entry.resolve(parsed.result)
    }
  }

  private failAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.cleanup?.()
      entry.reject(error)
    }
  }

  private writeNotification(method: string, proc: ChildProcess): void {
    try {
      proc.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`)
    } catch {
      // Ignore write error on exiting child
    }
  }

  private sendRaw(
    method: string,
    params: Record<string, unknown>,
    targetProc?: ChildProcess,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const proc = targetProc ?? this.proc
    if (!proc || !proc.stdin) {
      return Promise.reject(new Error("FCG_MCP_NOT_RUNNING: worker process is not running"))
    }
    if (signal?.aborted) {
      return Promise.reject(new Error(`FCG_ABORTED: ${method} aborted`))
    }
    const id = this.nextId++
    const frame = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`
    if (Buffer.byteLength(frame, "utf8") > this.maxOutputBytes) {
      return Promise.reject(new Error(`FCG_OUTPUT_TOO_LARGE: request exceeded ${this.maxOutputBytes} bytes`))
    }

    return new Promise((resolvePromise, rejectPromise) => {
      const onAbort = () => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        clearTimeout(entry.timer)
        rejectPromise(new Error(`FCG_ABORTED: ${method} aborted`))
      }
      const cleanup = signal ? () => signal.removeEventListener("abort", onAbort) : undefined
      signal?.addEventListener("abort", onAbort, { once: true })

      const timer = setTimeout(() => {
        this.pending.delete(id)
        cleanup?.()
        rejectPromise(new Error(`FCG_TIMEOUT: ${method} timed out after ${this.requestTimeoutMs}ms`))
      }, this.requestTimeoutMs)

      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer, cleanup })
      try {
        proc.stdin!.write(frame)
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        cleanup?.()
        rejectPromise(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  async callToolText(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    await this.ensureStarted(signal)
    const result = (await this.sendRaw("tools/call", { name, arguments: args }, undefined, signal)) as
      | { readonly content?: readonly { readonly text?: string }[] }
      | undefined
    const text = result?.content?.[0]?.text
    if (typeof text !== "string") {
      throw new Error(`FCG_EMPTY_RESULT: ${name} returned no content`)
    }
    return text
  }

  async shutdown(): Promise<void> {
    this.closed = true
    const proc = this.proc
    this.proc = undefined
    this.initialized = false
    this.failAllPending(new Error("FCG_MCP_CLOSED: worker shut down"))
    if (!proc) return
    try {
      proc.stdin?.end()
    } catch {
      // Ignore already closed stdin
    }
    await new Promise<void>((resolveWait) => {
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL")
        } catch {
          // Ignore already exited
        }
        resolveWait()
      }, 250)
      proc.once("close", () => {
        clearTimeout(timer)
        resolveWait()
      })
    })
  }
}

/**
 * Bounded, scrubbed-environment adapter for `fcg` (>= 0.6.0) Code-Mode SDK operations.
 */
export class FcgCliClient {
  private readonly canonicalRoot: string
  private readonly fcgBin: string
  private readonly requestTimeoutMs: number
  private readonly maxOutputBytes: number
  private readonly scrubbedEnv: Record<string, string>
  private readonly noSync: boolean
  private readonly mcp: FcgMcpWorker

  constructor(options: FcgCliClientOptions) {
    const resolvedRoot = resolve(options.root)
    this.canonicalRoot = existsSync(resolvedRoot) ? realpathSync(resolvedRoot) : resolvedRoot
    const bin = options.fcgBin ?? resolveFcgBinary(options.env)
    if (!bin) {
      throw new Error("FCG_NOT_FOUND: could not locate fcg binary (set RUNRAIL_FCG_BIN or install fcg on PATH)")
    }
    this.fcgBin = bin
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.maxOutputBytes = options.maxOutputBytes ?? MAX_FRAME_BYTES
    this.scrubbedEnv = buildScrubbedFcgLspEnv(options.env)
    this.noSync = options.noSync ?? true
    this.mcp = new FcgMcpWorker(
      this.fcgBin,
      this.canonicalRoot,
      this.scrubbedEnv,
      this.requestTimeoutMs,
      this.maxOutputBytes,
    )
  }

  async shutdown(): Promise<void> {
    await this.mcp.shutdown()
  }

  private exec(args: readonly string[], stdinPayload?: string, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) {
      return Promise.reject(new Error(`FCG_ABORTED: fcg ${args[0] ?? ""} aborted`))
    }
    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(this.fcgBin, [...args], {
        cwd: this.canonicalRoot,
        env: this.scrubbedEnv,
        stdio: [stdinPayload === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      })

      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let stdoutBytes = 0
      let stderrBytes = 0
      let settled = false

      const onAbort = () => {
        child.kill("SIGKILL")
        finish(() => rejectPromise(new Error(`FCG_ABORTED: fcg ${args[0] ?? ""} aborted`)))
      }

      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
        fn()
      }

      signal?.addEventListener("abort", onAbort, { once: true })

      const timer = setTimeout(() => {
        child.kill("SIGKILL")
        finish(() => rejectPromise(new Error(`FCG_TIMEOUT: fcg ${args[0] ?? ""} timed out after ${this.requestTimeoutMs}ms`)))
      }, this.requestTimeoutMs)

      child.on("error", (err) => {
        finish(() => rejectPromise(new Error(`FCG_SPAWN_FAILED: ${err.message}`)))
      })

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.byteLength
        if (stdoutBytes > this.maxOutputBytes) {
          child.kill("SIGKILL")
          finish(() => rejectPromise(new Error(`FCG_OUTPUT_TOO_LARGE: output exceeded ${this.maxOutputBytes} bytes`)))
          return
        }
        stdoutChunks.push(chunk)
      })

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrBytes < 8192) {
          stderrBytes += chunk.byteLength
          stderrChunks.push(chunk)
        }
      })

      child.on("close", (code) => {
        const stdout = Buffer.concat(stdoutChunks).toString("utf8")
        if (code === 0) {
          finish(() => resolvePromise(stdout))
          return
        }
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim()
        finish(() => rejectPromise(new Error(`FCG_EXIT_${code ?? "SIGNAL"}: ${stderr || `fcg ${args[0] ?? ""} failed`}`)))
      })

      if (stdinPayload !== undefined && child.stdin) {
        child.stdin.on("error", () => undefined)
        child.stdin.end(stdinPayload, "utf8")
      }
    })
  }

  private async execJson<T>(args: readonly string[], stdinPayload?: string, signal?: AbortSignal): Promise<T> {
    const stdout = await this.exec(args, stdinPayload, signal)
    const trimmed = stdout.trim()
    if (trimmed.length === 0) {
      throw new Error(`FCG_EMPTY_JSON: fcg ${args[0] ?? ""} returned empty output`)
    }
    return JSON.parse(trimmed) as T
  }

  private syncFlags(): readonly string[] {
    return this.noSync ? ["--no-sync"] : []
  }

  async find(
    query: string,
    options?: CodeModeFcgFindOptions,
    signal?: AbortSignal,
  ): Promise<readonly CodeModeFcgFindResult[]> {
    const mcpArgs: Record<string, unknown> = { query, json: true }
    if (options?.kind !== undefined) mcpArgs.kind = options.kind
    if (options?.pathPrefix !== undefined) mcpArgs.pathPrefix = options.pathPrefix
    if (options?.compact === true) mcpArgs.compact = true
    if (options?.exact === true) mcpArgs.exact = true
    if (options?.limit !== undefined) mcpArgs.limit = options.limit
    if (options?.maxTokens !== undefined) mcpArgs.maxTokens = options.maxTokens

    const text = await this.mcp.callToolText("fcg_find", mcpArgs, signal)
    const raw = JSON.parse(text) as
      | RawFcgFindHit[]
      | { readonly hits?: readonly RawFcgFindHit[]; readonly matches?: readonly RawFcgFindHit[]; readonly results?: readonly RawFcgFindHit[] }
    const hits: readonly RawFcgFindHit[] = Array.isArray(raw) ? raw : (raw?.hits ?? raw?.matches ?? raw?.results ?? [])
    return hits
      .filter((hit): hit is RawFcgFindHit & { readonly path: string } => typeof hit.path === "string" && hit.path.length > 0)
      .map((hit) => ({
        symbol: hit.symbol ?? hit.label ?? hit.path,
        kind: hit.kind ?? "symbol",
        path: hit.path,
        line: typeof hit.line === "number" && hit.line >= 1 ? hit.line : 1,
        ...(typeof hit.column === "number" ? { column: hit.column } : {}),
      }))
  }

  async outline(
    paths: readonly string[],
    options?: CodeModeFcgOutlineOptions,
    signal?: AbortSignal,
  ): Promise<unknown> {
    // fcg 0.9.0 removed standalone `fcg_outline`; use `outline[:2]:<path>` inside `fcg_slice` (max 8 spans/call).
    const prefix = options?.depth === 2 ? "outline:2:" : "outline:"
    const chunks: string[][] = []
    for (let i = 0; i < paths.length; i += 8) {
      chunks.push(paths.slice(i, i + 8).map((p) => `${prefix}${p}`))
    }
    if (chunks.length === 1) {
      const mcpArgs: Record<string, unknown> = { spans: chunks[0], json: true }
      if (options?.maxTokens !== undefined) mcpArgs.maxTokens = options.maxTokens
      const text = await this.mcp.callToolText("fcg_slice", mcpArgs, signal)
      return JSON.parse(text) as unknown
    }
    const mergedEntries: unknown[] = []
    let lastMeta: Record<string, unknown> = {}
    for (const spans of chunks) {
      const mcpArgs: Record<string, unknown> = { spans, json: true }
      if (options?.maxTokens !== undefined) mcpArgs.maxTokens = options.maxTokens
      const text = await this.mcp.callToolText("fcg_slice", mcpArgs, signal)
      const parsed = JSON.parse(text) as Record<string, unknown>
      if (Array.isArray(parsed.entries)) mergedEntries.push(...parsed.entries)
      lastMeta = parsed
    }
    return { ...lastMeta, entries: mergedEntries, total: mergedEntries.length }
  }

  async explore(
    query: string,
    options?: {
      readonly pathPrefix?: string
      readonly maxEntries?: number
      readonly hops?: number
      readonly includeTests?: boolean
      readonly maxTokens?: number
    },
    signal?: AbortSignal,
  ): Promise<CodeModeFcgExploreResult> {
    const mcpArgs: Record<string, unknown> = { query }
    if (options?.pathPrefix !== undefined) mcpArgs.pathPrefix = options.pathPrefix
    if (options?.maxEntries !== undefined) mcpArgs.maxEntries = options.maxEntries
    if (options?.hops !== undefined) mcpArgs.hops = options.hops
    if (options?.includeTests === true) mcpArgs.includeTests = true
    if (options?.maxTokens !== undefined) mcpArgs.maxTokens = options.maxTokens

    const text = await this.mcp.callToolText("fcg_explore", mcpArgs, signal)
    return { query, text, truncated: false }
  }

  async impact(
    symbol: string,
    options?: CodeModeFcgImpactOptions,
    signal?: AbortSignal,
  ): Promise<CodeModeFcgImpactResult> {
    const mcpArgs: Record<string, unknown> = { target: symbol, json: true }
    if (options?.direction !== undefined) mcpArgs.direction = options.direction
    if (options?.maxHops !== undefined) mcpArgs.hops = options.maxHops
    if (options?.includeTests === true) mcpArgs.includeTests = true
    if (options?.bundle === true) mcpArgs.bundle = true
    if (options?.maxTokens !== undefined) mcpArgs.maxTokens = options.maxTokens

    const text = await this.mcp.callToolText("fcg_impact", mcpArgs, signal)
    const raw = JSON.parse(text) as
      | RawFcgImpactHit[]
      | {
          readonly callers?: readonly RawFcgImpactHit[]
          readonly callees?: readonly RawFcgImpactHit[]
          readonly hits?: readonly RawFcgImpactHit[]
          readonly bundle?: string
          readonly definition?: string
        }
    const mapHits = (items: readonly RawFcgImpactHit[]) =>
      items
        .filter((hit) => typeof hit.file_path === "string" && hit.file_path.length > 0)
        .map((hit) => ({
          symbol: hit.symbol ?? "",
          path: hit.file_path!,
          line: typeof hit.line_start === "number" && hit.line_start >= 1 ? hit.line_start : 1,
        }))
    const callerList: readonly RawFcgImpactHit[] = Array.isArray(raw) ? raw : (raw?.callers ?? raw?.hits ?? [])
    const callers = mapHits(callerList)
    const callees = !Array.isArray(raw) && Array.isArray(raw?.callees) ? mapHits(raw.callees) : undefined
    const bundleText = !Array.isArray(raw)
      ? (typeof raw?.bundle === "string" ? raw.bundle : typeof raw?.definition === "string" ? raw.definition : undefined)
      : undefined
    return {
      symbol,
      callers,
      ...(callees !== undefined ? { callees } : {}),
      totalCallers: callers.length,
      ...(bundleText !== undefined ? { bundleText } : {}),
    }
  }

  async slice(path: string, startLine: number, endLine: number, signal?: AbortSignal): Promise<string> {
    return this.sliceMany([`${path}:${startLine}-${endLine}`], { contextLines: 0 }, signal)
  }

  async sliceMany(
    spans: readonly string[],
    options?: CodeModeFcgSliceOptions,
    signal?: AbortSignal,
  ): Promise<string> {
    const mcpArgs: Record<string, unknown> = { spans: [...spans], json: true }
    mcpArgs.contextLines = options?.contextLines ?? 0
    if (options?.maxTokens !== undefined) mcpArgs.maxTokens = options.maxTokens

    const text = await this.mcp.callToolText("fcg_slice", mcpArgs, signal)
    const raw = JSON.parse(text) as RawFcgSliceEntry[] | { readonly slices?: readonly RawFcgSliceEntry[] }
    const entries: readonly RawFcgSliceEntry[] = Array.isArray(raw) ? raw : (raw?.slices ?? [])
    return entries
      .map((entry) => entry.content ?? "")
      .filter((chunk) => chunk.length > 0)
      .join("\n")
  }

  async trace(
    fromSymbol: string,
    toSymbol: string,
    options?: { readonly maxDepth?: number },
    signal?: AbortSignal,
  ): Promise<readonly string[]> {
    const mcpArgs: Record<string, unknown> = {
      target: `trace:${fromSymbol}->${toSymbol}`,
      json: true,
    }
    if (options?.maxDepth !== undefined) {
      mcpArgs.hops = Math.min(12, Math.max(1, options.maxDepth))
    }

    const text = await this.mcp.callToolText("fcg_impact", mcpArgs, signal)
    const raw = JSON.parse(text) as RawFcgTraceResponse
    if (!Array.isArray(raw?.paths)) return []
    return raw.paths
      .map((entry) =>
        (entry.steps ?? [])
          .map((step: RawFcgTraceStep) => {
            const loc = step.file_path ? ` (${step.file_path}:${step.line_start ?? 1})` : ""
            return `${step.symbol ?? "?"}${loc}`
          })
          .join(" -> "),
      )
      .filter((line) => line.length > 0)
  }

  async plan(
    target: string,
    options?: CodeModeFcgPlanOptions,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const mcpArgs: Record<string, unknown> = {
      target: `plan:${target}`,
      mode: "plan",
      json: true,
    }
    if (options?.hops !== undefined) {
      mcpArgs.hops = Math.min(3, Math.max(1, options.hops))
    }
    if (options?.includeTests === true) mcpArgs.includeTests = true
    mcpArgs.maxTokens = options?.maxTokens ?? 4000

    const text = await this.mcp.callToolText("fcg_impact", mcpArgs, signal)
    return JSON.parse(text) as unknown
  }

  async audit(
    options?: CodeModeFcgAuditOptions,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const mcpArgs: Record<string, unknown> = { json: true }
    if (options?.pathPrefix !== undefined) mcpArgs.pathPrefix = options.pathPrefix
    if (options?.includeTests === true) mcpArgs.includeTests = true
    if (options?.limit !== undefined) mcpArgs.limit = options.limit
    if (options?.maxTokens !== undefined) mcpArgs.maxTokens = options.maxTokens

    const text = await this.mcp.callToolText("fcg_audit", mcpArgs, signal)
    return JSON.parse(text) as unknown
  }

  async clones(
    options?: CodeModeFcgClonesOptions,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const mcpArgs: Record<string, unknown> = { json: true }
    if (options?.pathPrefix !== undefined) mcpArgs.pathPrefix = options.pathPrefix
    if (options?.minNodes !== undefined) mcpArgs.minNodes = options.minNodes
    if (options?.limit !== undefined) mcpArgs.limit = options.limit
    if (options?.maxTokens !== undefined) mcpArgs.maxTokens = options.maxTokens

    const text = await this.mcp.callToolText("fcg_clones", mcpArgs, signal)
    return JSON.parse(text) as unknown
  }

  async query(
    pattern: string,
    options?: CodeModeFcgQueryOptions,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const mcpArgs: Record<string, unknown> = { pattern, json: true }
    if (options?.pathPrefix !== undefined) mcpArgs.pathPrefix = options.pathPrefix
    if (options?.limit !== undefined) mcpArgs.limit = options.limit
    if (options?.maxTokens !== undefined) mcpArgs.maxTokens = options.maxTokens

    const text = await this.mcp.callToolText("fcg_query", mcpArgs, signal)
    return JSON.parse(text) as unknown
  }

  async affected(ref?: string, signal?: AbortSignal): Promise<readonly string[]> {
    const args: string[] = ["affected", ...this.syncFlags(), "--path", this.canonicalRoot, "--json"]
    if (ref !== undefined && ref.trim().length > 0) {
      const target = ref.startsWith("git:") || ref.includes("/") || ref.includes(".") ? ref : `git:${ref}`
      args.push("--", target)
    }

    const raw = await this.execJson<RawFcgAffectedResponse>(args, undefined, signal)
    const seen = new Set<string>()
    for (const hit of [...(raw?.direct ?? []), ...(raw?.transitive ?? [])]) {
      if (typeof hit.file_path === "string" && hit.file_path.length > 0) {
        seen.add(hit.file_path)
      }
    }
    return [...seen]
  }

  async diff(options?: CodeModeFcgDiffOptions, signal?: AbortSignal): Promise<unknown> {
    const args: string[] = ["diff", ...this.syncFlags(), "--path", this.canonicalRoot, "--json"]
    if (options?.ref !== undefined) args.push("--ref", options.ref)
    if (options?.context !== undefined) args.push("--context", String(options.context))
    if (options?.summary === true) args.push("--summary")
    if (options?.maxTokens !== undefined) args.push("--max-tokens", String(options.maxTokens))
    if (options?.paths && options.paths.length > 0) {
      args.push("--", ...options.paths)
    }
    return this.execJson<unknown>(args, undefined, signal)
  }

  async review(options?: CodeModeFcgReviewOptions, signal?: AbortSignal): Promise<unknown> {
    const args: string[] = ["review", ...this.syncFlags(), "--path", this.canonicalRoot, "--json"]
    if (options?.hops !== undefined) args.push("--hops", String(options.hops))
    if (options?.markdown === true) args.push("--markdown")
    if (options?.ref !== undefined) args.push("--", options.ref)
    return this.execJson<unknown>(args, undefined, signal)
  }

  async refs(target: string, options?: CodeModeFcgRefsOptions, signal?: AbortSignal): Promise<unknown> {
    const args: string[] = ["refs", ...this.syncFlags(), "--path", this.canonicalRoot, "--json"]
    if (options?.pathPrefix !== undefined) args.push("--prefix", options.pathPrefix)
    if (options?.access !== undefined) args.push("--access", options.access)
    if (options?.limit !== undefined) args.push("--limit", String(options.limit))
    if (options?.maxTokens !== undefined) args.push("--max-tokens", String(options.maxTokens))
    args.push("--", target)
    return this.execJson<unknown>(args, undefined, signal)
  }

  async conflicts(options?: CodeModeFcgConflictsOptions, signal?: AbortSignal): Promise<unknown> {
    const args: string[] = ["conflicts", ...this.syncFlags(), "--path", this.canonicalRoot, "--json"]
    if (options?.context !== undefined) args.push("--context", String(options.context))
    if (options?.maxTokens !== undefined) args.push("--max-tokens", String(options.maxTokens))
    if (options?.paths && options.paths.length > 0) {
      args.push("--", ...options.paths)
    }
    return this.execJson<unknown>(args, undefined, signal)
  }

  async overlap(options?: CodeModeFcgOverlapOptions, signal?: AbortSignal): Promise<unknown> {
    const args: string[] = ["overlap", ...this.syncFlags(), "--path", this.canonicalRoot, "--json"]
    if (options?.includeTests === true) args.push("--include-tests")
    if (options?.maxTokens !== undefined) args.push("--max-tokens", String(options.maxTokens))
    if (options?.peer !== undefined) args.push("--", options.peer)
    return this.execJson<unknown>(args, undefined, signal)
  }

  async stats(signal?: AbortSignal): Promise<unknown> {
    const args: string[] = ["stats", ...this.syncFlags(), "--json", "--", this.canonicalRoot]
    return this.execJson<unknown>(args, undefined, signal)
  }

  async dead(options?: CodeModeFcgDeadOptions, signal?: AbortSignal): Promise<unknown> {
    const args: string[] = ["dead", ...this.syncFlags(), "--path", this.canonicalRoot, "--json"]
    if (options?.exportedOnly === true) args.push("--exported-only")
    if (options?.limit !== undefined) args.push("--limit", String(options.limit))
    return this.execJson<unknown>(args, undefined, signal)
  }

  async cycles(options?: CodeModeFcgCyclesOptions, signal?: AbortSignal): Promise<unknown> {
    const args: string[] = ["cycles", ...this.syncFlags(), "--path", this.canonicalRoot, "--json"]
    if (options?.limit !== undefined) args.push("--limit", String(options.limit))
    return this.execJson<unknown>(args, undefined, signal)
  }

  async boundaries(signal?: AbortSignal): Promise<unknown> {
    const args: string[] = ["boundaries", ...this.syncFlags(), "--path", this.canonicalRoot, "--json"]
    return this.execJson<unknown>(args, undefined, signal)
  }

  /**
   * Computes a read-only preview of a declarative batch of symbolic edits (`apply: false`).
   * Never passes `--apply` to `fcg edit batch`.
   */
  async editBatch(
    ops: readonly CodeModeFcgEditOp[],
    options?: { readonly check?: boolean; readonly force?: boolean },
    signal?: AbortSignal,
  ): Promise<CodeModeFcgEditBatchResult> {
    const args: string[] = ["edit", "batch", "-", ...this.syncFlags(), "--path", this.canonicalRoot, "--json"]
    if (options?.check === true) args.push("--check")

    const payload = JSON.stringify({
      ops: ops.map((item) => ({
        target: item.target,
        op: item.op,
        ...(item.body === undefined ? {} : { body: item.body }),
        ...(item.expected_hash === undefined ? {} : { expected_hash: item.expected_hash }),
        force: options?.force === true,
      })),
      apply: false,
    })

    const raw = await this.execJson<RawFcgEditBatchResponse>(args, payload, signal)
    const diff = Array.isArray(raw?.files)
      ? raw.files
          .map((file) => file.diff ?? "")
          .filter((chunk) => chunk.length > 0)
          .join("\n")
      : ""
    const diagnostics = Array.isArray(raw?.diagnostics) && raw.diagnostics.length > 0
      ? raw.diagnostics
          .map((diag) => `${diag.path ?? "?"}:${diag.line ?? 1} ${diag.severity ?? "error"}: ${diag.message ?? ""}`)
          .join("\n")
      : null
    return {
      applied: false,
      totalOps: typeof raw?.total_ops === "number" ? raw.total_ops : ops.length,
      diff,
      diagnostics,
    }
  }
}

function raceSignal<T>(promise: Promise<T>, signal: AbortSignal, message: string): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error(message))
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => rejectPromise(new Error(message))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolvePromise(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        rejectPromise(error)
      },
    )
  })
}

export function createFcgCodeModeHandlers(
  root: string,
  options: Omit<FcgCliClientOptions, "root"> = {},
): Pick<
  CodeModeHostHandlers,
  | "fcgFind"
  | "fcgOutline"
  | "fcgExplore"
  | "fcgImpact"
  | "fcgSlice"
  | "fcgSliceMany"
  | "fcgTrace"
  | "fcgPlan"
  | "fcgAudit"
  | "fcgClones"
  | "fcgQuery"
  | "fcgAffected"
  | "fcgDiff"
  | "fcgReview"
  | "fcgRefs"
  | "fcgConflicts"
  | "fcgOverlap"
  | "fcgStats"
  | "fcgDead"
  | "fcgCycles"
  | "fcgBoundaries"
  | "fcgEditBatch"
> & { readonly close: () => Promise<void> } {
  const bin = options.fcgBin ?? resolveFcgBinary(options.env)
  if (!bin) {
    return { close: async () => undefined }
  }
  const client = new FcgCliClient({ ...options, root, fcgBin: bin })
  return {
    fcgFind: (query, opts, signal) => client.find(query, opts, signal),
    fcgOutline: (paths, opts, signal) => client.outline(paths, opts, signal),
    fcgExplore: (query, opts, signal) => client.explore(query, opts, signal),
    fcgImpact: (symbol, opts, signal) => client.impact(symbol, opts, signal),
    fcgSlice: (path, startLine, endLine, signal) => client.slice(path, startLine, endLine, signal),
    fcgSliceMany: (spans, opts, signal) => client.sliceMany(spans, opts, signal),
    fcgTrace: (fromSymbol, toSymbol, opts, signal) => client.trace(fromSymbol, toSymbol, opts, signal),
    fcgPlan: (target, opts, signal) => client.plan(target, opts, signal),
    fcgAudit: (opts, signal) => client.audit(opts, signal),
    fcgClones: (opts, signal) => client.clones(opts, signal),
    fcgQuery: (pattern, opts, signal) => client.query(pattern, opts, signal),
    fcgAffected: (ref, signal) => client.affected(ref, signal),
    fcgDiff: (opts, signal) => client.diff(opts, signal),
    fcgReview: (opts, signal) => client.review(opts, signal),
    fcgRefs: (target, opts, signal) => client.refs(target, opts, signal),
    fcgConflicts: (opts, signal) => client.conflicts(opts, signal),
    fcgOverlap: (opts, signal) => client.overlap(opts, signal),
    fcgStats: (signal) => client.stats(signal),
    fcgDead: (opts, signal) => client.dead(opts, signal),
    fcgCycles: (opts, signal) => client.cycles(opts, signal),
    fcgBoundaries: (signal) => client.boundaries(signal),
    fcgEditBatch: (ops, opts, signal) => client.editBatch(ops, opts, signal),
    close: () => client.shutdown(),
  }
}

export interface DefaultCodeModeHandlersHandle {
  readonly handlers: CodeModeHostHandlers
  readonly close: () => Promise<void>
}

/**
 * Builds the default FCG + lazy LSP Code-Mode host handlers for a workspace root.
 */
export function createDefaultCodeModeHandlers(
  root: string,
  options: Omit<FcgCliClientOptions, "root"> = {},
): DefaultCodeModeHandlersHandle {
  const bin = options.fcgBin ?? resolveFcgBinary(options.env)
  if (!bin) {
    return {
      handlers: {},
      close: async () => undefined,
    }
  }

  const { close: closeFcg, ...fcgHandlers } = createFcgCodeModeHandlers(root, { ...options, fcgBin: bin })
  let lspClient: FcgLspClient | undefined
  let lspHandlers: ReturnType<typeof createLspCodeModeHandlers> | undefined

  const getLsp = () => {
    if (!lspHandlers) {
      lspClient = new FcgLspClient({
        root,
        fcgBin: bin,
        requestTimeoutMs: options.requestTimeoutMs,
        maxFrameBytes: options.maxOutputBytes,
        env: options.env,
      })
      lspHandlers = createLspCodeModeHandlers(lspClient)
    }
    return lspHandlers
  }

  return {
    handlers: {
      ...fcgHandlers,
      lspStatus: (signal) => getLsp().lspStatus!(signal),
      lspDefinition: (path, line, col, signal) => getLsp().lspDefinition!(path, line, col, signal),
      lspReferences: (path, line, col, opts, signal) => getLsp().lspReferences!(path, line, col, opts, signal),
      lspHover: (path, line, col, signal) => getLsp().lspHover!(path, line, col, signal),
      lspDiagnostics: (path, signal) => getLsp().lspDiagnostics!(path, signal),
      lspSymbols: (path, signal) => getLsp().lspSymbols!(path, signal),
      lspCallHierarchy: (path, line, col, direction, signal) => getLsp().lspCallHierarchy!(path, line, col, direction, signal),
      lspRenamePreview: (path, line, col, newName, signal) => getLsp().lspRenamePreview!(path, line, col, newName, signal),
    },
    close: async () => {
      const active = lspClient
      lspClient = undefined
      lspHandlers = undefined
      await Promise.all([closeFcg(), active?.shutdown()])
    },
  }
}
