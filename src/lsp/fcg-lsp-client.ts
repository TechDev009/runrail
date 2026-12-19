import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import type {
  CodeModeHostHandlers,
  CodeModeLspCallHierarchy,
  CodeModeLspDiagnostic,
  CodeModeLspHover,
  CodeModeLspLocation,
  CodeModeLspRenamePreview,
  CodeModeLspStatus,
  CodeModeLspSymbol,
} from "../codemode/sdk.ts"

export const MAX_FRAME_BYTES = 4 * 1024 * 1024
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000

const SAFE_ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "RUSTUP_HOME",
  "CARGO_HOME",
  "GOPATH",
  "GOROOT",
  "PYENV_ROOT",
  "VIRTUAL_ENV",
  "NVM_DIR",
  "NODE_PATH",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
]

export function buildScrubbedFcgLspEnv(sourceEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of SAFE_ENV_ALLOWLIST) {
    const val = sourceEnv[key]
    if (typeof val === "string" && val.length > 0) {
      env[key] = val
    }
  }
  return env
}

export function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveFcgBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.RUNRAIL_FCG_BIN?.trim()
  if (explicit && isExecutableFile(explicit)) {
    return explicit
  }

  const pathVar = env.PATH ?? ""
  for (const dir of pathVar.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, "fcg")
    if (isExecutableFile(candidate)) {
      return candidate
    }
  }

  const home = env.HOME ?? homedir()
  const fallbacks = [
    "/opt/homebrew/bin/fcg",
    "/usr/local/bin/fcg",
    join(home, ".local", "bin", "fcg"),
    join(home, ".cargo", "bin", "fcg"),
  ]
  for (const candidate of fallbacks) {
    if (isExecutableFile(candidate)) {
      return candidate
    }
  }
  return undefined
}

export interface FcgLspClientOptions {
  readonly root: string
  readonly fcgBin?: string
  readonly command?: readonly string[]
  readonly requestTimeoutMs?: number
  readonly maxFrameBytes?: number
  readonly env?: NodeJS.ProcessEnv
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly cleanup?: () => void
}

interface JsonRpcResponse {
  readonly id?: number
  readonly result?: unknown
  readonly error?: { readonly code?: number; readonly message?: string }
}

/**
 * Read-only stdio JSON-RPC client for `fcg lsp serve <root>`.
 *
 * Security invariants:
 * - Scrubs ambient environment variables to `SAFE_ENV_ALLOWLIST`.
 * - Enforces a strict 4 MiB line cap on stdout responses.
 * - Never sends LSP mutating methods (formatting, rename, codeAction, applyEdit).
 */
export class FcgLspClient {
  private readonly canonicalRoot: string
  private readonly command: readonly string[]
  private readonly requestTimeoutMs: number
  private readonly maxFrameBytes: number
  private readonly scrubbedEnv: Record<string, string>

  private proc: Bun.Subprocess<"pipe", "pipe", "ignore"> | undefined
  private startPromise: Promise<void> | undefined
  private nextId = 1
  private initialized = false
  private closed = false
  private readonly pending = new Map<number, PendingRequest>()
  private readonly decoder = new TextDecoder()

  constructor(options: FcgLspClientOptions) {
    const resolvedRoot = resolve(options.root)
    this.canonicalRoot = existsSync(resolvedRoot) ? realpathSync(resolvedRoot) : resolvedRoot
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES
    this.scrubbedEnv = buildScrubbedFcgLspEnv(options.env)

    if (options.command && options.command.length > 0) {
      this.command = [...options.command]
    } else {
      const bin = options.fcgBin ?? resolveFcgBinary(options.env)
      if (!bin) {
        throw new Error("FCG_LSP_NOT_FOUND: could not locate fcg binary (set RUNRAIL_FCG_BIN or install fcg on PATH)")
      }
      this.command = [bin, "lsp", "serve", this.canonicalRoot]
    }
  }

  private async ensureStarted(signal?: AbortSignal): Promise<void> {
    if (this.closed) {
      throw new Error("FCG_LSP_CLOSED: client has been shut down")
    }
    if (signal?.aborted) {
      throw new Error("FCG_LSP_ABORTED: request aborted before start")
    }
    if (this.proc && this.initialized) {
      return
    }
    if (!this.startPromise) {
      this.startPromise = (async () => {
        const proc = Bun.spawn([...this.command], {
          cwd: this.canonicalRoot,
          env: this.scrubbedEnv,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "ignore",
        })
        this.proc = proc
        void this.readLoop(proc)
        try {
          await this.sendRaw("initialize", { root: this.canonicalRoot }, proc)
          this.initialized = true
        } catch (error) {
          if (this.proc === proc) {
            this.proc = undefined
            this.initialized = false
          }
          try {
            proc.kill()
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
    await raceWithAbort(this.startPromise, signal, "FCG_LSP_ABORTED: startup aborted")
  }

  private async readLoop(proc: Bun.Subprocess<"pipe", "pipe", "ignore">): Promise<void> {
    const reader = proc.stdout.getReader()
    let buffer = ""
    let bufferedBytes = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        bufferedBytes += value.byteLength
        if (bufferedBytes > this.maxFrameBytes && !value.includes(0x0a)) {
          this.failAllPending(new Error(`FCG_LSP_FRAME_TOO_LARGE: response exceeded ${this.maxFrameBytes} bytes`))
          proc.kill()
          return
        }
        buffer += this.decoder.decode(value, { stream: true })
        for (;;) {
          const nl = buffer.indexOf("\n")
          if (nl < 0) {
            if (Buffer.byteLength(buffer, "utf8") > this.maxFrameBytes) {
              this.failAllPending(new Error(`FCG_LSP_FRAME_TOO_LARGE: response exceeded ${this.maxFrameBytes} bytes`))
              proc.kill()
              return
            }
            break
          }
          const line = buffer.slice(0, nl).trim()
          buffer = buffer.slice(nl + 1)
          bufferedBytes = Buffer.byteLength(buffer, "utf8")
          if (line.length === 0) continue
          if (Buffer.byteLength(line, "utf8") > this.maxFrameBytes) {
            this.failAllPending(new Error(`FCG_LSP_FRAME_TOO_LARGE: response exceeded ${this.maxFrameBytes} bytes`))
            proc.kill()
            return
          }
          this.handleLine(line)
        }
      }
    } catch (error) {
      this.failAllPending(error instanceof Error ? error : new Error(String(error)))
    } finally {
      if (this.proc === proc) {
        this.proc = undefined
        this.initialized = false
      }
      this.failAllPending(new Error("FCG_LSP_EOF: fcg lsp serve exited unexpectedly"))
    }
  }

  private handleLine(line: string): void {
    let parsed: JsonRpcResponse
    try {
      parsed = JSON.parse(line) as JsonRpcResponse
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
      entry.reject(new Error(`FCG_LSP_RPC_ERROR: ${parsed.error.message ?? "unknown error"}`))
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

  private sendRaw(
    method: string,
    params: Record<string, unknown>,
    targetProc?: Bun.Subprocess<"pipe", "pipe", "ignore">,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const proc = targetProc ?? this.proc
    if (!proc) {
      return Promise.reject(new Error("FCG_LSP_NOT_RUNNING: worker process is not running"))
    }
    if (signal?.aborted) {
      return Promise.reject(new Error(`FCG_LSP_ABORTED: ${method} aborted`))
    }
    const id = this.nextId++
    const frame = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`
    if (Buffer.byteLength(frame, "utf8") > this.maxFrameBytes) {
      return Promise.reject(new Error(`FCG_LSP_FRAME_TOO_LARGE: request exceeded ${this.maxFrameBytes} bytes`))
    }

    return new Promise((resolvePromise, rejectPromise) => {
      const onAbort = () => {
        const pending = this.pending.get(id)
        if (!pending) return
        this.pending.delete(id)
        clearTimeout(pending.timer)
        rejectPromise(new Error(`FCG_LSP_ABORTED: ${method} aborted`))
      }
      const cleanup = signal ? () => signal.removeEventListener("abort", onAbort) : undefined
      signal?.addEventListener("abort", onAbort, { once: true })

      const timer = setTimeout(() => {
        this.pending.delete(id)
        cleanup?.()
        rejectPromise(new Error(`FCG_LSP_TIMEOUT: ${method} timed out after ${this.requestTimeoutMs}ms`))
      }, this.requestTimeoutMs)

      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer, cleanup })
      try {
        proc.stdin.write(frame)
        void proc.stdin.flush()
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        cleanup?.()
        rejectPromise(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private async request<T>(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    await this.ensureStarted(signal)
    return (await this.sendRaw(method, params, undefined, signal)) as T
  }

  async status(signal?: AbortSignal): Promise<CodeModeLspStatus> {
    const raw = await this.request<RawLspStatus>("lsp/status", {}, signal)
    return normalizeLspStatus(raw, this.canonicalRoot)
  }

  async definition(path: string, line: number, col: number, signal?: AbortSignal): Promise<readonly CodeModeLspLocation[]> {
    return this.request<readonly CodeModeLspLocation[]>("lsp/definition", { path, line, col }, signal)
  }

  async references(
    path: string,
    line: number,
    col: number,
    options?: { readonly includeDeclaration?: boolean },
    signal?: AbortSignal,
  ): Promise<readonly CodeModeLspLocation[]> {
    return this.request<readonly CodeModeLspLocation[]>(
      "lsp/references",
      {
        path,
        line,
        col,
        includeDeclaration: options?.includeDeclaration ?? false,
      },
      signal,
    )
  }

  async hover(path: string, line: number, col: number, signal?: AbortSignal): Promise<CodeModeLspHover | null> {
    const raw = await this.request<RawLspHover | null>("lsp/hover", { path, line, col }, signal)
    return normalizeLspHover(raw)
  }

  async diagnostics(path: string, signal?: AbortSignal): Promise<readonly CodeModeLspDiagnostic[]> {
    return this.request<readonly CodeModeLspDiagnostic[]>("lsp/diagnostics", { path }, signal)
  }

  async symbols(path: string, signal?: AbortSignal): Promise<readonly CodeModeLspSymbol[]> {
    const raw = await this.request<readonly RawLspSymbol[]>("lsp/symbols", { path }, signal)
    return Array.isArray(raw) ? raw.map(normalizeLspSymbol) : []
  }

  async callHierarchy(
    path: string,
    line: number,
    col: number,
    direction: "incoming" | "outgoing" | "both" = "both",
    signal?: AbortSignal,
  ): Promise<CodeModeLspCallHierarchy> {
    if (direction === "both") {
      const [incomingRaw, outgoingRaw] = await Promise.all([
        this.request<RawLspCallHierarchy>("lsp/call_hierarchy", { path, line, col, direction: "incoming" }, signal),
        this.request<RawLspCallHierarchy>("lsp/call_hierarchy", { path, line, col, direction: "outgoing" }, signal),
      ])
      if (isShapedCallHierarchy(incomingRaw)) return incomingRaw
      return {
        target: null,
        incoming: normalizeCallEdges(incomingRaw),
        outgoing: normalizeCallEdges(outgoingRaw),
      }
    }
    const raw = await this.request<RawLspCallHierarchy>("lsp/call_hierarchy", { path, line, col, direction }, signal)
    if (isShapedCallHierarchy(raw)) return raw
    const edges = normalizeCallEdges(raw)
    return {
      target: null,
      incoming: direction === "incoming" ? edges : [],
      outgoing: direction === "outgoing" ? edges : [],
    }
  }

  async renamePreview(
    path: string,
    line: number,
    col: number,
    newName: string,
    signal?: AbortSignal,
  ): Promise<CodeModeLspRenamePreview> {
    return this.request<CodeModeLspRenamePreview>(
      "lsp/renamePreview",
      {
        path,
        line,
        col,
        newName,
      },
      signal,
    )
  }

  async shutdown(): Promise<void> {
    this.closed = true
    const proc = this.proc
    this.initialized = false
    if (!proc) return
    try {
      await Promise.race([
        this.sendRaw("shutdown", {}, proc),
        new Promise((resolveWait) => setTimeout(resolveWait, 1500)),
      ])
    } catch {
      // Best-effort graceful shutdown
    }
    if (this.proc === proc) {
      this.proc = undefined
    }
    this.failAllPending(new Error("FCG_LSP_CLOSED: client shut down"))
    try {
      proc.stdin.end()
    } catch {
      // Ignore already closed stdin
    }
    try {
      await Promise.race([proc.exited, new Promise((resolveWait) => setTimeout(resolveWait, 250))])
    } catch {
      // Ignore exit wait errors
    }
    try {
      proc.kill()
    } catch {
      // Ignore already exited process
    }
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal, message: string): Promise<T> {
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

interface RawLspServerStatus {
  readonly language?: string
  readonly server?: string
  readonly server_name?: string
  readonly available?: boolean
  readonly running?: boolean
  readonly binary?: string
  readonly binary_path?: string
  readonly pid?: number
  readonly last_error?: string
  readonly unhealthy?: boolean
}

interface RawLspStatus {
  readonly root?: string
  readonly workspace_root?: string
  readonly servers?: readonly RawLspServerStatus[]
}

interface RawLspHover {
  readonly markdown?: string
  readonly contents?: string
  readonly range?: CodeModeLspHover["range"]
  readonly line?: number
  readonly end_line?: number
}

interface RawLspSymbol {
  readonly name: string
  readonly kind: string
  readonly detail?: string
  readonly path: string
  readonly line: number
  readonly col?: number
  readonly end_line: number
  readonly end_col?: number
  readonly children?: readonly RawLspSymbol[]
}

interface RawLspCallEdge {
  readonly name: string
  readonly kind: string
  readonly detail?: string
  readonly path: string
  readonly line: number
  readonly col: number
}

type RawLspCallHierarchy = CodeModeLspCallHierarchy | readonly RawLspCallEdge[]

function normalizeLspStatus(raw: RawLspStatus | null | undefined, fallbackRoot: string): CodeModeLspStatus {
  const servers = Array.isArray(raw?.servers)
    ? raw.servers.map((entry) => ({
        language: entry.language ?? "",
        server: entry.server ?? entry.server_name ?? "",
        available: entry.available === true,
        running: entry.running === true,
        ...((entry.binary ?? entry.binary_path) !== undefined ? { binary: entry.binary ?? entry.binary_path } : {}),
        ...(entry.pid !== undefined ? { pid: entry.pid } : {}),
        ...(entry.last_error !== undefined
          ? { last_error: entry.last_error }
          : entry.unhealthy === true
            ? { last_error: "server unhealthy" }
            : {}),
      }))
    : []
  return {
    root: raw?.root ?? raw?.workspace_root ?? fallbackRoot,
    servers,
  }
}

function normalizeLspHover(raw: RawLspHover | null | undefined): CodeModeLspHover | null {
  if (!raw || typeof raw !== "object") return null
  const markdown = typeof raw.markdown === "string" ? raw.markdown : typeof raw.contents === "string" ? raw.contents : ""
  if (markdown.length === 0) return null
  const range =
    raw.range ??
    (typeof raw.line === "number"
      ? {
          start_line: raw.line,
          start_col: 1,
          end_line: typeof raw.end_line === "number" ? raw.end_line : raw.line,
          end_col: 1,
        }
      : undefined)
  return range === undefined ? { markdown } : { markdown, range }
}

function normalizeLspSymbol(raw: RawLspSymbol): CodeModeLspSymbol {
  return {
    name: raw.name,
    kind: raw.kind,
    ...(raw.detail === undefined ? {} : { detail: raw.detail }),
    path: raw.path,
    line: raw.line,
    col: raw.col ?? 1,
    end_line: raw.end_line,
    end_col: raw.end_col ?? 1,
    ...(Array.isArray(raw.children) ? { children: raw.children.map(normalizeLspSymbol) } : {}),
  }
}

function isShapedCallHierarchy(value: RawLspCallHierarchy | null | undefined): value is CodeModeLspCallHierarchy {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "incoming" in value &&
    "outgoing" in value &&
    Array.isArray(value.incoming) &&
    Array.isArray(value.outgoing)
  )
}

function normalizeCallEdges(value: RawLspCallHierarchy | null | undefined): readonly CodeModeLspCallHierarchy["incoming"][number][] {
  if (!Array.isArray(value)) return []
  return value.map((edge) => ({
    name: edge.name,
    kind: edge.kind,
    ...(edge.detail === undefined ? {} : { detail: edge.detail }),
    path: edge.path,
    line: edge.line,
    col: edge.col,
  }))
}

export function createLspCodeModeHandlers(client: FcgLspClient): Pick<
  CodeModeHostHandlers,
  | "lspStatus"
  | "lspDefinition"
  | "lspReferences"
  | "lspHover"
  | "lspDiagnostics"
  | "lspSymbols"
  | "lspCallHierarchy"
  | "lspRenamePreview"
> {
  return {
    lspStatus: (signal) => client.status(signal),
    lspDefinition: (path, line, col, signal) => client.definition(path, line, col, signal),
    lspReferences: (path, line, col, options, signal) => client.references(path, line, col, options, signal),
    lspHover: (path, line, col, signal) => client.hover(path, line, col, signal),
    lspDiagnostics: (path, signal) => client.diagnostics(path, signal),
    lspSymbols: (path, signal) => client.symbols(path, signal),
    lspCallHierarchy: (path, line, col, direction, signal) => client.callHierarchy(path, line, col, direction, signal),
    lspRenamePreview: (path, line, col, newName, signal) => client.renamePreview(path, line, col, newName, signal),
  }
}
