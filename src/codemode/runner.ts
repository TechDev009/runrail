import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { terminateProcessTree } from "../backend/process-tree.ts"
import { ISOLATED_BUN_FLAGS } from "../isolated-bun.ts"
import type { WorkspacePolicy } from "../workspace/policy.ts"
import { filteredEnvironment } from "../workspace/policy.ts"
import { dispatchCodeModeRpc, type CodeModeHostHandlers, type CodeModeProposal } from "./sdk.ts"

export const CODE_MODE_LIMITS = Object.freeze({
  TIMEOUT_MS: 5_000,
  MAX_MEMORY_MB: 128,
  MAX_RPC_CALLS: 64,
  MAX_PAYLOAD_BYTES: 256 * 1024,
  MAX_SCRIPT_BYTES: 64 * 1024,
})

export type CodeModeErrorCode =
  | "CODEMODE_INVALID_INPUT"
  | "CODEMODE_FORBIDDEN_CAPABILITY"
  | "CODEMODE_TIMEOUT"
  | "CODEMODE_MEMORY_LIMIT"
  | "CODEMODE_RPC_LIMIT"
  | "CODEMODE_PAYLOAD_LIMIT"
  | "CODEMODE_RUNTIME_ERROR"

export class CodeModeSandboxError extends Error {
  constructor(readonly code: CodeModeErrorCode, message: string) {
    super(message)
    this.name = "CodeModeSandboxError"
  }
}

export interface CodeModeRunOptions {
  readonly script: string
  readonly policy: WorkspacePolicy
  readonly handlers?: CodeModeHostHandlers
  readonly timeoutMs?: number
  readonly maxMemoryMb?: number
  readonly maxRpcCalls?: number
  readonly maxPayloadBytes?: number
  readonly signal?: AbortSignal
}

export interface CodeModeRunResult {
  readonly ok: boolean
  readonly result?: unknown
  readonly logs: readonly string[]
  readonly proposals: readonly CodeModeProposal[]
  readonly rpcCalls: number
  readonly durationMs: number
  readonly rssBytes?: number
  readonly timedOut: boolean
  readonly truncated: boolean
  readonly errorCode?: CodeModeErrorCode
  readonly error?: string
}

const WORKER_PATH = join(dirname(fileURLToPath(import.meta.url)), "worker.ts")

/**
 * Static pre-flight check rejecting raw filesystem, network, process, or dynamic code-gen primitives.
 * Paired with runtime global lockdown in `worker.ts` for defense in depth (S7).
 */
const FORBIDDEN_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/\bimport\s+[\s\S]*?\bfrom\s+["'](?:node:|bun:|fs\b|child_process\b|net\b|http\b|https\b|dgram\b|tls\b|dns\b|os\b|worker_threads\b|cluster\b|vm\b)/, "module import is forbidden in Code-Mode"],
  [/\b(?:import|require)\s*\(/, "dynamic import() and require() are forbidden in Code-Mode"],
  [/\bBun\s*\.\s*(?:spawn|spawnSync|file|write|serve|connect|listen|env)\b|\bBun\b/, "Bun global is forbidden in Code-Mode"],
  [/\bprocess\s*\.\s*(?:env|exit|kill|dlopen|binding|mainModule)\b|\bprocess\b/, "process global is forbidden in Code-Mode"],
  [/\b(?:fetch|XMLHttpRequest|WebSocket|EventSource)\b/, "network primitives are forbidden in Code-Mode"],
  [/\b(?:eval|Function)\s*\(|\bnew\s+Function\b/, "dynamic code evaluation is forbidden in Code-Mode"],
  [/\b(?:Worker|SharedWorker)\b/, "worker spawning is forbidden in Code-Mode"],
]

export function validateCodeModeScript(script: string): void {
  if (typeof script !== "string" || script.trim().length === 0) {
    throw new CodeModeSandboxError("CODEMODE_INVALID_INPUT", "Code-Mode script must be a non-empty string")
  }
  if (Buffer.byteLength(script, "utf8") > CODE_MODE_LIMITS.MAX_SCRIPT_BYTES) {
    throw new CodeModeSandboxError("CODEMODE_INVALID_INPUT", `Code-Mode script exceeds ${CODE_MODE_LIMITS.MAX_SCRIPT_BYTES} byte limit`)
  }
  for (const [pattern, reason] of FORBIDDEN_PATTERNS) {
    if (pattern.test(script)) {
      throw new CodeModeSandboxError("CODEMODE_FORBIDDEN_CAPABILITY", `Sandbox blocked script: ${reason}`)
    }
  }
}

export async function runCodeMode(options: CodeModeRunOptions): Promise<CodeModeRunResult> {
  const startedAt = Date.now()
  const timeoutMs = clamp(options.timeoutMs ?? CODE_MODE_LIMITS.TIMEOUT_MS, 50, CODE_MODE_LIMITS.TIMEOUT_MS)
  const maxMemoryMb = clamp(options.maxMemoryMb ?? CODE_MODE_LIMITS.MAX_MEMORY_MB, 16, CODE_MODE_LIMITS.MAX_MEMORY_MB)
  const maxRpcCalls = clamp(options.maxRpcCalls ?? CODE_MODE_LIMITS.MAX_RPC_CALLS, 1, CODE_MODE_LIMITS.MAX_RPC_CALLS)
  const maxPayloadBytes = clamp(options.maxPayloadBytes ?? CODE_MODE_LIMITS.MAX_PAYLOAD_BYTES, 1024, CODE_MODE_LIMITS.MAX_PAYLOAD_BYTES)

  try {
    validateCodeModeScript(options.script)
  } catch (error) {
    const code = error instanceof CodeModeSandboxError ? error.code : "CODEMODE_INVALID_INPUT"
    return {
      ok: false,
      logs: Object.freeze([]),
      proposals: Object.freeze([]),
      rpcCalls: 0,
      durationMs: Date.now() - startedAt,
      timedOut: false,
      truncated: false,
      errorCode: code,
      error: error instanceof Error ? error.message : String(error),
    }
  }

  if (options.signal?.aborted) {
    return {
      ok: false,
      logs: Object.freeze([]),
      proposals: Object.freeze([]),
      rpcCalls: 0,
      durationMs: Date.now() - startedAt,
      timedOut: false,
      truncated: false,
      errorCode: "CODEMODE_RUNTIME_ERROR",
      error: "Code-Mode execution cancelled before start",
    }
  }

  const child = Bun.spawn([process.execPath, ...ISOLATED_BUN_FLAGS, "--smol", WORKER_PATH], {
    cwd: options.policy.root,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: filteredEnvironment(),
    detached: true,
  })

  const proposals: CodeModeProposal[] = []
  let rpcCalls = 0
  let timedOut = false
  let payloadExceeded = false
  let stopping: Promise<void> | undefined
  const rpcAbort = new AbortController()
  const stop = (): Promise<void> => {
    if (!rpcAbort.signal.aborted) rpcAbort.abort()
    return (stopping ??= terminateProcessTree(child))
  }

  const timer = setTimeout(() => {
    timedOut = true
    void stop()
  }, timeoutMs)

  const onAbort = (): void => {
    void stop()
  }
  options.signal?.addEventListener("abort", onAbort, { once: true })

  const writeFrame = (frame: unknown): void => {
    try {
      child.stdin.write(`${JSON.stringify(frame)}\n`)
      void child.stdin.flush()
    } catch {
      // Child may have exited
    }
  }

  writeFrame({
    type: "init",
    script: options.script,
    maxMemoryMb,
    maxPayloadBytes,
  })

  let doneFrame: {
    ok: boolean
    result?: unknown
    logs?: string[]
    error?: string
    durationMs?: number
    rssBytes?: number
  } | undefined

  const readStdout = async (): Promise<void> => {
    const reader = child.stdout.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    let totalBytes = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        totalBytes += value.byteLength
        if (totalBytes > maxPayloadBytes * 2) {
          payloadExceeded = true
          await stop()
          break
        }
        buffer += decoder.decode(value, { stream: true })
        for (;;) {
          const nl = buffer.indexOf("\n")
          if (nl < 0) break
          const line = buffer.slice(0, nl).trim()
          buffer = buffer.slice(nl + 1)
          if (line.length === 0) continue
          let msg: Record<string, unknown>
          try {
            msg = JSON.parse(line) as Record<string, unknown>
          } catch {
            continue
          }
          if (msg.type === "rpc.call") {
            const id = typeof msg.id === "number" ? msg.id : 0
            const method = typeof msg.method === "string" ? msg.method : ""
            const params = Array.isArray(msg.params) ? msg.params : []
            rpcCalls += 1
            if (rpcCalls > maxRpcCalls) {
              writeFrame({
                type: "rpc.result",
                id,
                ok: false,
                error: `CODEMODE_RPC_LIMIT: exceeded max ${maxRpcCalls} RPC calls`,
              })
              await stop()
              return
            }
            try {
              const result = await raceAbort(
                dispatchCodeModeRpc(method, params, options.policy, options.handlers ?? {}, proposals, rpcAbort.signal),
                rpcAbort.signal,
              )
              writeFrame({ type: "rpc.result", id, ok: true, result })
            } catch (error) {
              if (rpcAbort.signal.aborted) {
                return
              }
              writeFrame({
                type: "rpc.result",
                id,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              })
            }
          } else if (msg.type === "done") {
            doneFrame = msg as typeof doneFrame
          }
        }
      }
    } finally {
      reader.releaseLock()
    }
  }

  let stderrSnippet = ""
  const readStderr = async (): Promise<void> => {
    const reader = child.stderr.getReader()
    const decoder = new TextDecoder()
    const MAX_STDERR_BYTES = 4096
    let collected = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (collected < MAX_STDERR_BYTES) {
          const slice = value.subarray(0, MAX_STDERR_BYTES - collected)
          stderrSnippet += decoder.decode(slice, { stream: true })
          collected += slice.byteLength
        }
      }
    } finally {
      reader.releaseLock()
    }
  }

  try {
    await Promise.all([readStdout(), readStderr(), child.exited])
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener("abort", onAbort)
  }

  const durationMs = doneFrame?.durationMs ?? Date.now() - startedAt

  if (timedOut) {
    return {
      ok: false,
      logs: Object.freeze(doneFrame?.logs ?? []),
      proposals: Object.freeze(proposals),
      rpcCalls,
      durationMs,
      timedOut: true,
      truncated: false,
      errorCode: "CODEMODE_TIMEOUT",
      error: `Code-Mode execution exceeded ${timeoutMs}ms wall-clock limit`,
    }
  }

  if (rpcCalls > maxRpcCalls) {
    return {
      ok: false,
      logs: Object.freeze(doneFrame?.logs ?? []),
      proposals: Object.freeze(proposals),
      rpcCalls,
      durationMs,
      timedOut: false,
      truncated: false,
      errorCode: "CODEMODE_RPC_LIMIT",
      error: `Code-Mode execution exceeded ${maxRpcCalls} host RPC call limit`,
    }
  }

  if (payloadExceeded) {
    return {
      ok: false,
      logs: Object.freeze([]),
      proposals: Object.freeze(proposals),
      rpcCalls,
      durationMs,
      timedOut: false,
      truncated: true,
      errorCode: "CODEMODE_PAYLOAD_LIMIT",
      error: `Code-Mode output exceeded ${maxPayloadBytes} byte payload cap`,
    }
  }

  if (doneFrame === undefined) {
    const detail = stderrSnippet.trim().slice(0, 300)
    return {
      ok: false,
      logs: Object.freeze([]),
      proposals: Object.freeze(proposals),
      rpcCalls,
      durationMs,
      timedOut: false,
      truncated: false,
      errorCode: "CODEMODE_RUNTIME_ERROR",
      error: detail.length > 0 ? `Code-Mode worker terminated without a result: ${detail}` : "Code-Mode worker terminated without a result",
    }
  }

  const serializedPayload = JSON.stringify({
    result: doneFrame.result ?? null,
    logs: doneFrame.logs ?? [],
    proposals,
  })
  if (Buffer.byteLength(serializedPayload, "utf8") > maxPayloadBytes) {
    return {
      ok: false,
      logs: Object.freeze(doneFrame.logs ?? []),
      proposals: Object.freeze(proposals),
      rpcCalls,
      durationMs,
      rssBytes: doneFrame.rssBytes,
      timedOut: false,
      truncated: true,
      errorCode: "CODEMODE_PAYLOAD_LIMIT",
      error: `Code-Mode output exceeded ${maxPayloadBytes} byte payload cap`,
    }
  }

  if (!doneFrame.ok) {
    const errText = doneFrame.error ?? "Code-Mode execution failed"
    const errorCode: CodeModeErrorCode = errText.includes("CODEMODE_MEMORY_LIMIT") ? "CODEMODE_MEMORY_LIMIT" : "CODEMODE_RUNTIME_ERROR"
    return {
      ok: false,
      logs: Object.freeze(doneFrame.logs ?? []),
      proposals: Object.freeze(proposals),
      rpcCalls,
      durationMs,
      rssBytes: doneFrame.rssBytes,
      timedOut: false,
      truncated: false,
      errorCode,
      error: errText,
    }
  }

  return {
    ok: true,
    result: doneFrame.result,
    logs: Object.freeze(doneFrame.logs ?? []),
    proposals: Object.freeze(proposals),
    rpcCalls,
    durationMs,
    rssBytes: doneFrame.rssBytes,
    timedOut: false,
    truncated: false,
  }
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return max
  return Math.max(min, Math.min(max, Math.floor(value)))
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("CODEMODE_TIMEOUT: execution aborted"))
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => rejectPromise(new Error("CODEMODE_TIMEOUT: execution aborted"))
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
