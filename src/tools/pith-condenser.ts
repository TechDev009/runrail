/**
 * Optional thin adapter delegating command-output condensation to the standalone `pith` binary.
 *
 * `runrail` intentionally bundles zero condensation parsers or rules: if `pith` is absent,
 * disabled (`RUNRAIL_PITH=0`), times out, or fails, `condenseWithPith` returns `null` and
 * `run_command` falls back cleanly to raw bounded output.
 */

export interface PithCondenseRequest {
  readonly text: string
  readonly commandHint?: string
  readonly budgetBytes: number
  readonly focus?: string
  readonly binary?: string
  readonly timeoutMs?: number
  readonly env?: Readonly<Record<string, string | undefined>>
}

export interface PithCondenseResult {
  readonly text: string
  readonly kind: string
  readonly condensed: boolean
  readonly originalBytes: number
  readonly outputBytes: number
  readonly artifactId: string | null
}

/** Skip spawning `pith` on outputs smaller than this threshold (UTF-8 bytes). */
export const MIN_PITH_CONDENSE_BYTES = 1_024
const DEFAULT_PITH_TIMEOUT_MS = 2_000
const MAX_PITH_RESPONSE_BYTES = 1024 * 1024
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const SAFE_ENV_KEYS: readonly string[] = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "PITH_SPILL_DIR"]

/** Returns `false` when the user opted out via `RUNRAIL_PITH=0`, `false`, or `off`. */
export function isPithEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const flag = env.RUNRAIL_PITH?.trim().toLowerCase()
  return flag !== "0" && flag !== "false" && flag !== "off"
}

/**
 * Resolve the `pith` executable path (`RUNRAIL_PITH_BIN`, else `"pith"` on `PATH`).
 * Rejects empty, leading-dash, or whitespace-containing values to avoid option injection.
 */
export function resolvePithBinary(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const custom = env.RUNRAIL_PITH_BIN?.trim()
  if (!custom || custom.length === 0 || custom.length > 512 || custom.startsWith("-") || /\s/.test(custom)) {
    return "pith"
  }
  return custom
}

/** Build a minimal allowlisted environment so host secrets are never leaked to `pith`. */
export function pithChildEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of SAFE_ENV_KEYS) {
    const value = env[key]
    if (typeof value === "string" && value.length > 0) {
      out[key] = value
    }
  }
  return out
}

/**
 * Pipe `request.text` through `pith project --json`.
 * Returns `null` if disabled, below threshold, missing, timed out, non-zero, or malformed.
 */
export async function condenseWithPith(request: PithCondenseRequest): Promise<PithCondenseResult | null> {
  const env = request.env ?? process.env
  if (!isPithEnabled(env)) return null
  if (Buffer.byteLength(request.text, "utf8") < MIN_PITH_CONDENSE_BYTES) return null

  const binary = request.binary ?? resolvePithBinary(env)
  if (binary.length === 0 || binary.startsWith("-") || /\s/.test(binary)) return null

  const args = ["project", "--budget", String(Math.max(128, Math.floor(request.budgetBytes))), "--json"]
  if (request.commandHint && request.commandHint.length > 0) {
    args.push("--hint", request.commandHint.slice(0, 256))
  }
  if (request.focus && request.focus.trim().length > 0) {
    args.push("--focus", request.focus.trim().slice(0, 256))
  }

  const timeoutMs = request.timeoutMs ?? DEFAULT_PITH_TIMEOUT_MS
  let child: ReturnType<typeof Bun.spawn>
  try {
    child = Bun.spawn([binary, ...args], {
      stdin: new Blob([request.text]),
      stdout: "pipe",
      stderr: "ignore",
      env: pithChildEnvironment(env),
    })
  } catch {
    return null
  }

  let timedOut = false
  const killChild = (): void => {
    try {
      child.kill()
    } catch {
      // Child already exited.
    }
  }
  const timer = setTimeout(() => {
    timedOut = true
    killChild()
  }, timeoutMs)

  try {
    const stdoutStream = child.stdout
    if (!stdoutStream || typeof stdoutStream === "number") return null
    const rawOut = await readLimited(stdoutStream, MAX_PITH_RESPONSE_BYTES, killChild)
    const exitCode = await child.exited
    if (timedOut || exitCode !== 0 || rawOut === null) return null

    const parsed: unknown = JSON.parse(rawOut)
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null
    const obj = parsed as Record<string, unknown>
    if (
      typeof obj.text !== "string" ||
      typeof obj.kind !== "string" ||
      typeof obj.condensed !== "boolean" ||
      typeof obj.original_bytes !== "number" ||
      typeof obj.output_bytes !== "number" ||
      (obj.artifact_id !== null && (typeof obj.artifact_id !== "string" || !SHA256_HEX_RE.test(obj.artifact_id)))
    ) {
      return null
    }
    return {
      text: obj.text,
      kind: obj.kind,
      condensed: obj.condensed,
      originalBytes: obj.original_bytes,
      outputBytes: obj.output_bytes,
      artifactId: obj.artifact_id,
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export interface PithSliceRequest {
  readonly artifactId: string
  readonly start?: number
  readonly lines?: number
  readonly budgetBytes?: number
  readonly binary?: string
  readonly timeoutMs?: number
  readonly env?: Readonly<Record<string, string | undefined>>
}

export interface PithSearchRequest {
  readonly artifactId: string
  readonly query: string
  readonly max?: number
  readonly budgetBytes?: number
  readonly binary?: string
  readonly timeoutMs?: number
  readonly env?: Readonly<Record<string, string | undefined>>
}

/**
 * Recover a bounded line slice from the `pith` spill store by SHA-256 artifact ID.
 * Returns `null` if disabled, invalid ID, missing, timed out, or non-zero.
 */
export async function slicePithArtifact(request: PithSliceRequest): Promise<string | null> {
  if (!SHA256_HEX_RE.test(request.artifactId)) return null
  const start = Number.isSafeInteger(request.start) && (request.start ?? 0) >= 1 ? request.start! : 1
  const lines = Number.isSafeInteger(request.lines) && (request.lines ?? 0) >= 1 ? Math.min(request.lines!, 400) : 80
  const budget = Math.max(128, Math.min(Math.floor(request.budgetBytes ?? 8_192), 65_536))
  return runPithText(
    ["slice", request.artifactId, "--start", String(start), "--lines", String(lines), "--budget", String(budget)],
    request,
  )
}

/**
 * Search a spilled `pith` artifact by SHA-256 ID with bounded output.
 * Returns `null` if disabled, invalid ID, empty query, missing, timed out, or non-zero.
 */
export async function searchPithArtifact(request: PithSearchRequest): Promise<string | null> {
  if (!SHA256_HEX_RE.test(request.artifactId)) return null
  const query = request.query.trim()
  if (query.length === 0 || query.length > 256 || /[\x00-\x1f\x7f]/.test(query)) return null
  const max = Number.isSafeInteger(request.max) && (request.max ?? 0) >= 1 ? Math.min(request.max!, 100) : 20
  const budget = Math.max(128, Math.min(Math.floor(request.budgetBytes ?? 8_192), 65_536))
  return runPithText(
    ["search", request.artifactId, query, "--max", String(max), "--budget", String(budget)],
    request,
  )
}

async function runPithText(
  args: readonly string[],
  options: {
    readonly binary?: string
    readonly timeoutMs?: number
    readonly env?: Readonly<Record<string, string | undefined>>
  },
): Promise<string | null> {
  const env = options.env ?? process.env
  if (!isPithEnabled(env)) return null
  const binary = options.binary ?? resolvePithBinary(env)
  if (binary.length === 0 || binary.startsWith("-") || /\s/.test(binary)) return null

  const timeoutMs = options.timeoutMs ?? DEFAULT_PITH_TIMEOUT_MS
  let child: ReturnType<typeof Bun.spawn>
  try {
    child = Bun.spawn([binary, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      env: pithChildEnvironment(env),
    })
  } catch {
    return null
  }

  let timedOut = false
  const killChild = (): void => {
    try {
      child.kill()
    } catch {
      // Child already exited.
    }
  }
  const timer = setTimeout(() => {
    timedOut = true
    killChild()
  }, timeoutMs)

  try {
    const stdoutStream = child.stdout
    if (!stdoutStream || typeof stdoutStream === "number") return null
    const rawOut = await readLimited(stdoutStream, MAX_PITH_RESPONSE_BYTES, killChild)
    const exitCode = await child.exited
    if (timedOut || exitCode !== 0 || rawOut === null) return null
    return rawOut
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function readLimited(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  onLimitExceeded: () => void,
): Promise<string | null> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        onLimitExceeded()
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}
