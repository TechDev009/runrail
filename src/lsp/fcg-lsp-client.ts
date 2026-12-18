import { existsSync, realpathSync } from "node:fs"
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

export function resolveFcgBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.RUNRAIL_FCG_BIN?.trim()
  if (explicit && existsSync(explicit)) {
    return explicit
  }

  const pathVar = env.PATH ?? ""
  for (const dir of pathVar.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, "fcg")
    if (existsSync(candidate)) {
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
    if (existsSync(candidate)) {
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

  private async ensureStarted(): Promise<void> {
    if (this.closed) {
      throw new Error("FCG_LSP_CLOSED: client has been shut down")
    }
    if (this.proc && this.initialized) {
      return
    }
    if (!this.proc) {
      this.proc = Bun.spawn([...this.command], {
        cwd: this.canonicalRoot,
        env: this.scrubbedEnv,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
      })
      void this.readLoop(this.proc)
    }
    if (!this.initialized) {
      await this.sendRaw("initialize", { root: this.canonicalRoot })
      this.initialized = true
    }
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
      entry.reject(error)
    }
  }

  private sendRaw(method: string, params: Record<string, unknown>): Promise<unknown> {
    const proc = this.proc
    if (!proc) {
      return Promise.reject(new Error("FCG_LSP_NOT_RUNNING: worker process is not running"))
    }
    const id = this.nextId++
    const frame = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`
    if (Buffer.byteLength(frame, "utf8") > this.maxFrameBytes) {
      return Promise.reject(new Error(`FCG_LSP_FRAME_TOO_LARGE: request exceeded ${this.maxFrameBytes} bytes`))
    }

    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectPromise(new Error(`FCG_LSP_TIMEOUT: ${method} timed out after ${this.requestTimeoutMs}ms`))
      }, this.requestTimeoutMs)

      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer })
      try {
        proc.stdin.write(frame)
        void proc.stdin.flush()
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        rejectPromise(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    await this.ensureStarted()
    return (await this.sendRaw(method, params)) as T
  }

  async status(): Promise<CodeModeLspStatus> {
    return this.request<CodeModeLspStatus>("lsp/status", {})
  }

  async definition(path: string, line: number, col: number): Promise<readonly CodeModeLspLocation[]> {
    return this.request<readonly CodeModeLspLocation[]>("lsp/definition", { path, line, col })
  }

  async references(
    path: string,
    line: number,
    col: number,
    options?: { readonly includeDeclaration?: boolean },
  ): Promise<readonly CodeModeLspLocation[]> {
    return this.request<readonly CodeModeLspLocation[]>("lsp/references", {
      path,
      line,
      col,
      include_declaration: options?.includeDeclaration ?? false,
    })
  }

  async hover(path: string, line: number, col: number): Promise<CodeModeLspHover | null> {
    return this.request<CodeModeLspHover | null>("lsp/hover", { path, line, col })
  }

  async diagnostics(path: string): Promise<readonly CodeModeLspDiagnostic[]> {
    return this.request<readonly CodeModeLspDiagnostic[]>("lsp/diagnostics", { path })
  }

  async symbols(path: string): Promise<readonly CodeModeLspSymbol[]> {
    return this.request<readonly CodeModeLspSymbol[]>("lsp/symbols", { path })
  }

  async callHierarchy(
    path: string,
    line: number,
    col: number,
    direction: "incoming" | "outgoing" | "both" = "both",
  ): Promise<CodeModeLspCallHierarchy> {
    return this.request<CodeModeLspCallHierarchy>("lsp/calls", { path, line, col, direction })
  }

  async renamePreview(
    path: string,
    line: number,
    col: number,
    newName: string,
  ): Promise<CodeModeLspRenamePreview> {
    return this.request<CodeModeLspRenamePreview>("lsp/renamePreview", {
      path,
      line,
      col,
      newName,
    })
  }

  async shutdown(): Promise<void> {
    this.closed = true
    const proc = this.proc
    this.proc = undefined
    this.initialized = false
    if (!proc) return
    try {
      await Promise.race([
        this.sendRaw("shutdown", {}),
        new Promise((resolveWait) => setTimeout(resolveWait, 1500)),
      ])
    } catch {
      // Best-effort graceful shutdown
    }
    this.failAllPending(new Error("FCG_LSP_CLOSED: client shut down"))
    try {
      proc.stdin.end()
    } catch {
      // Ignore already closed stdin
    }
    try {
      proc.kill()
    } catch {
      // Ignore already exited process
    }
  }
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
    lspStatus: () => client.status(),
    lspDefinition: (path, line, col) => client.definition(path, line, col),
    lspReferences: (path, line, col, options) => client.references(path, line, col, options),
    lspHover: (path, line, col) => client.hover(path, line, col),
    lspDiagnostics: (path) => client.diagnostics(path),
    lspSymbols: (path) => client.symbols(path),
    lspCallHierarchy: (path, line, col, direction) => client.callHierarchy(path, line, col, direction),
    lspRenamePreview: (path, line, col, newName) => client.renamePreview(path, line, col, newName),
  }
}
