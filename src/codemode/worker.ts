/**
 * Ephemeral isolated Code-Mode worker.
 *
 * Security invariants (S7):
 * - Runs in an isolated Bun process with `--env-file=/dev/null --config=/dev/null --smol`.
 * - Transpiles TypeScript with `Bun.Transpiler` BEFORE locking down `Bun`, `fetch`, `process`,
 *   `eval`, `Function`, `WebSocket`, `Worker`, etc.
 * - Communicates with the host solely over newline-delimited JSON on stdin/stdout.
 * - Enforces memory cap (`maxMemoryMb`) and bounded log output.
 */
export {}

interface WorkerInitMessage {
  readonly type: "init"
  readonly script: string
  readonly maxMemoryMb: number
  readonly maxPayloadBytes: number
}

interface RpcResponseMessage {
  readonly type: "rpc.result"
  readonly id: number
  readonly ok: boolean
  readonly result?: unknown
  readonly error?: string
}

const rawStdoutWrite = process.stdout.write.bind(process.stdout)
const rawExit = process.exit.bind(process)
const rawMemoryUsage = process.memoryUsage.bind(process)
const stdinReader = Bun.stdin.stream().getReader()
const textDecoder = new TextDecoder()
const textEncoder = new TextEncoder()
const transpiler = new Bun.Transpiler({ loader: "ts" })

function sendFrame(frame: unknown): void {
  rawStdoutWrite(`${JSON.stringify(frame)}\n`)
}

const pendingRpc = new Map<number, { resolve: (value: unknown) => void; reject: (reason: Error) => void }>()
let nextRpcId = 1
let initMessage: WorkerInitMessage | undefined
let resolveInit: ((msg: WorkerInitMessage) => void) | undefined

const initPromise = new Promise<WorkerInitMessage>((resolve) => {
  resolveInit = resolve
})

async function readStdinLoop(): Promise<void> {
  let stdinBuffer = ""
  try {
    for (;;) {
      const { done, value } = await stdinReader.read()
      if (done) break
      stdinBuffer += textDecoder.decode(value, { stream: true })
      for (;;) {
        const nl = stdinBuffer.indexOf("\n")
        if (nl < 0) break
        const line = stdinBuffer.slice(0, nl).trim()
        stdinBuffer = stdinBuffer.slice(nl + 1)
        if (line.length === 0) continue
        try {
          const msg = JSON.parse(line) as WorkerInitMessage | RpcResponseMessage
          if (msg.type === "init" && initMessage === undefined) {
            initMessage = msg
            resolveInit?.(msg)
          } else if (msg.type === "rpc.result") {
            const entry = pendingRpc.get(msg.id)
            if (entry !== undefined) {
              pendingRpc.delete(msg.id)
              if (msg.ok) entry.resolve(msg.result)
              else entry.reject(new Error(msg.error ?? "RPC error"))
            }
          }
        } catch {
          // Ignore malformed frames
        }
      }
    }
  } catch {
    // Stdin closed
  }
}
void readStdinLoop()

function checkMemory(maxMemoryMb: number): void {
  const rss = rawMemoryUsage().rss
  if (rss > maxMemoryMb * 1024 * 1024) {
    throw new Error(`CODEMODE_MEMORY_LIMIT: RSS ${Math.round(rss / (1024 * 1024))}MB exceeds ${maxMemoryMb}MB cap`)
  }
}

function callHostRpc(method: string, params: readonly unknown[], maxMemoryMb: number): Promise<unknown> {
  checkMemory(maxMemoryMb)
  const id = nextRpcId++
  return new Promise((resolve, reject) => {
    pendingRpc.set(id, { resolve, reject })
    sendFrame({ type: "rpc.call", id, method, params })
  })
}

function buildSdk(maxMemoryMb: number) {
  const rpc = (method: string, ...params: unknown[]) => callHostRpc(method, params, maxMemoryMb)
  return Object.freeze({
    fcg: Object.freeze({
      find: (query: string, options?: unknown) => rpc("fcg.find", query, options),
      outline: (paths: readonly string[], options?: unknown) => rpc("fcg.outline", paths, options),
      explore: (query: string, options?: unknown) => rpc("fcg.explore", query, options),
      impact: (symbol: string, options?: unknown) => rpc("fcg.impact", symbol, options),
      slice: (path: string, startLine: number, endLine: number) => rpc("fcg.slice", path, startLine, endLine),
      sliceMany: (spans: readonly string[], options?: unknown) => rpc("fcg.sliceMany", spans, options),
      trace: (fromSymbol: string, toSymbol: string, options?: unknown) => rpc("fcg.trace", fromSymbol, toSymbol, options),
      affected: (ref?: string) => rpc("fcg.affected", ref),
      diff: (options?: unknown) => rpc("fcg.diff", options),
      review: (options?: unknown) => rpc("fcg.review", options),
      refs: (target: string, options?: unknown) => rpc("fcg.refs", target, options),
      conflicts: (options?: unknown) => rpc("fcg.conflicts", options),
      overlap: (options?: unknown) => rpc("fcg.overlap", options),
      stats: () => rpc("fcg.stats"),
      dead: (options?: unknown) => rpc("fcg.dead", options),
      cycles: (options?: unknown) => rpc("fcg.cycles", options),
      boundaries: () => rpc("fcg.boundaries"),
      editBatch: (ops: readonly unknown[], options?: unknown) => rpc("fcg.editBatch", ops, options),
    }),
    pith: Object.freeze({
      slice: (artifactId: string, options?: unknown) => rpc("pith.slice", artifactId, options),
      search: (artifactId: string, query: string, options?: unknown) => rpc("pith.search", artifactId, query, options),
    }),
    lsp: Object.freeze({
      status: () => rpc("lsp.status"),
      definition: (path: string, line: number, col: number) => rpc("lsp.definition", path, line, col),
      references: (path: string, line: number, col: number, options?: unknown) => rpc("lsp.references", path, line, col, options),
      hover: (path: string, line: number, col: number) => rpc("lsp.hover", path, line, col),
      diagnostics: (path: string) => rpc("lsp.diagnostics", path),
      symbols: (path: string) => rpc("lsp.symbols", path),
      callHierarchy: (path: string, line: number, col: number, direction?: string) =>
        rpc("lsp.callHierarchy", path, line, col, direction),
      renamePreview: (path: string, line: number, col: number, newName: string) =>
        rpc("lsp.renamePreview", path, line, col, newName),
    }),
    buffers: Object.freeze({
      list: () => rpc("buffers.list"),
      read: (id: string) => rpc("buffers.read", id),
      proposePatch: (path: string, content: string, rationale: string) => rpc("buffers.proposePatch", path, content, rationale),
    }),
    tests: Object.freeze({
      runAffected: (options?: unknown) => rpc("tests.runAffected", options),
    }),
    preview: Object.freeze({
      snapshot: () => rpc("preview.snapshot"),
    }),
    worktree: Object.freeze({
      proposeCommand: (program: string, args: readonly string[], rationale: string) => rpc("worktree.proposeCommand", program, args, rationale),
    }),
  })
}

function lockdownGlobals(): void {
  // Capture function prototypes BEFORE removing globalThis.Function
  const fnProtos: object[] = [
    Function.prototype,
    Object.getPrototypeOf(async function () {}),
    Object.getPrototypeOf(function* () {}),
    Object.getPrototypeOf(async function* () {}),
  ]

  const blockedGlobals = [
    "Bun",
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "Worker",
    "SharedWorker",
    "process",
    "require",
    "eval",
    "Function",
    "importScripts",
    "Buffer",
    "SharedArrayBuffer",
    "Atomics",
  ]
  for (const name of blockedGlobals) {
    try {
      Object.defineProperty(globalThis, name, {
        value: undefined,
        writable: false,
        configurable: false,
      })
    } catch {
      // Ignore non-configurable globals
    }
  }

  // Strip ALL configurable properties from globalThis.Bun (non-configurable global object)
  // so methods like Bun.which, Bun.openInEditor, Bun.dns, Bun.udpSocket, Bun.resolveSync,
  // Bun.Glob, Bun.build, Bun.mmap, etc. cannot be reached via globalThis["B"+"un"].
  const bunGlobal = (globalThis as Record<string, unknown>).Bun
  if (bunGlobal !== null && typeof bunGlobal === "object") {
    for (const prop of Object.getOwnPropertyNames(bunGlobal)) {
      try {
        Object.defineProperty(bunGlobal, prop, {
          value: undefined,
          writable: false,
          configurable: false,
        })
      } catch {
        // Non-configurable Bun sub-object (e.g. Bun.dns, Bun.env): strip its own methods too.
        try {
          const sub = (bunGlobal as Record<string, unknown>)[prop]
          if (sub !== null && typeof sub === "object") {
            for (const subProp of Object.getOwnPropertyNames(sub)) {
              try {
                Object.defineProperty(sub, subProp, { value: undefined, writable: false, configurable: false })
              } catch {
                // Ignore non-configurable nested properties
              }
            }
          }
        } catch {
          // Ignore getter errors
        }
      }
    }
    for (const sym of Object.getOwnPropertySymbols(bunGlobal)) {
      try {
        Object.defineProperty(bunGlobal, sym, {
          value: undefined,
          writable: false,
          configurable: false,
        })
      } catch {
        // Ignore non-configurable symbol properties
      }
    }
  }

  // Neutralize prototype-chain Function constructor escapes:
  // ({}).constructor.constructor, (async()=>{}).constructor, (function*(){}).constructor, etc.
  for (const proto of fnProtos) {
    try {
      Object.defineProperty(proto, "constructor", {
        value: undefined,
        writable: false,
        configurable: false,
      })
    } catch {
      // Ignore non-configurable constructor
    }
  }
}

async function main(): Promise<void> {
  const init = await initPromise
  const startedAt = Date.now()
  const logs: string[] = []
  let logBytes = 0
  const maxLogBytes = Math.min(64 * 1024, Math.floor(init.maxPayloadBytes / 2))

  const pushLog = (level: string, args: unknown[]) => {
    const line = `[${level}] ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}`
    const bytes = textEncoder.encode(line).byteLength
    if (logBytes + bytes <= maxLogBytes) {
      logs.push(line)
      logBytes += bytes
    }
  }

  const sandboxConsole = Object.freeze({
    log: (...args: unknown[]) => pushLog("log", args),
    info: (...args: unknown[]) => pushLog("info", args),
    warn: (...args: unknown[]) => pushLog("warn", args),
    error: (...args: unknown[]) => pushLog("error", args),
  })

  try {
    checkMemory(init.maxMemoryMb)
    const wrappedTs = `async function __codemode_main__() {\n${init.script}\n}\nreturn __codemode_main__();`
    const jsBody = transpiler.transformSync(wrappedTs)
    const sdk = buildSdk(init.maxMemoryMb)
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
      ...args: string[]
    ) => (sdk: unknown, console: unknown, ...shadowed: undefined[]) => Promise<unknown>

    const fn = new AsyncFunction(
      "sdk",
      "console",
      "Bun",
      "process",
      "fetch",
      "require",
      "Function",
      "WebSocket",
      "Worker",
      `"use strict";\n${jsBody}`,
    )

    // Strip all dangerous globals before executing the compiled script
    lockdownGlobals()

    const memTimer = setInterval(() => {
      try {
        checkMemory(init.maxMemoryMb)
      } catch (err) {
        sendFrame({
          type: "done",
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          logs,
          durationMs: Date.now() - startedAt,
          rssBytes: rawMemoryUsage().rss,
        })
        rawExit(1)
      }
    }, 50)

    try {
      const result = await fn(sdk, sandboxConsole, undefined, undefined, undefined, undefined, undefined, undefined, undefined)
      checkMemory(init.maxMemoryMb)
      sendFrame({
        type: "done",
        ok: true,
        result: result === undefined ? null : result,
        logs,
        durationMs: Date.now() - startedAt,
        rssBytes: rawMemoryUsage().rss,
      })
      rawExit(0)
    } finally {
      clearInterval(memTimer)
    }
  } catch (error) {
    sendFrame({
      type: "done",
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      logs,
      durationMs: Date.now() - startedAt,
      rssBytes: rawMemoryUsage().rss,
    })
    rawExit(1)
  }
}

void main()
