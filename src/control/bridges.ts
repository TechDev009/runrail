import type { RunrailSessionController } from "../control.ts"
import { scanServers } from "../background/servers.ts"
import { BROWSER_ACTIONS, BrowserBridge, BrowserError, type BrowserAction } from "../browser/bridge.ts"
import { THREADS_ACTIONS, ThreadsBridge, ThreadsError, type ThreadsAction } from "../threads/bridge.ts"
import { COMPUTER_ACTIONS, ComputerBridge, ComputerError, type ComputerAction } from "../computer/bridge.ts"
import { ImageError } from "../images/generate.ts"
import {
  RUNRAIL_TERMINAL_MAX_INPUT_BYTES,
  RUNRAIL_TERMINAL_MAX_OUTPUT_BYTES,
  type RunrailTerminalBridge,
  type RunrailTerminalCapability,
  type RunrailTerminalChunk,
  type RunrailTerminalReadResult,
  type RunrailTerminalSession,
} from "../control-terminal.ts"
import { ControlRpcError, publicError } from "./errors.ts"
import type { ControlServices, RunrailControlRpcServerOptions, TerminalControlCapability } from "./types.ts"
import {
  isRecord,
  optionalBoolean,
  parseOptionalBound,
  parseRequiredBound,
  parseScalarEnum,
  requireBoolean,
  requireBoundedString,
  requireNativeId,
  requireString,
} from "./validators.ts"

const SERVER_SCAN_TTL_MS = 2_000
const BACKGROUND_STOP_TIMEOUT_MS = 10_000
const BACKGROUND_OUTPUT_DEFAULT = 64 * 1024
const BACKGROUND_OUTPUT_MAX = 256 * 1024

export async function readBoundedBody(request: Request, maxBodyBytes: number): Promise<Uint8Array> {
  const contentLength = request.headers.get("content-length")
  if (contentLength !== null) {
    if (!/^\d{1,16}$/.test(contentLength))
      throw new ControlRpcError("CONTROL_INVALID_REQUEST", 400, "content length is invalid")
    const declared = Number.parseInt(contentLength, 10)
    if (!Number.isSafeInteger(declared))
      throw new ControlRpcError("CONTROL_INVALID_REQUEST", 400, "content length is invalid")
    if (declared > maxBodyBytes)
      throw new ControlRpcError("CONTROL_BODY_LIMIT", 413, "control request exceeds body limit")
  }
  if (request.body === null) return new Uint8Array()
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > maxBodyBytes) {
        try {
          await reader.cancel()
        } catch {
          // The body is already over the limit; cancellation is best effort.
        }
        throw new ControlRpcError("CONTROL_BODY_LIMIT", 413, "control request exceeds body limit")
      }
      chunks.push(next.value)
    }
  } catch (error) {
    if (error instanceof ControlRpcError) throw error
    throw new ControlRpcError("CONTROL_BODY_READ_FAILED", 400, "control request body could not be read")
  } finally {
    reader.releaseLock()
  }
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

export async function listBackground(services: ControlServices, params: Record<string, unknown>) {
  const withServers = optionalBoolean(params.servers) ?? true
  const entries = services.live.backgroundEntries()
  if (!withServers) return { entries, lastLiveSeq: services.live.lastLiveSeq }
  const now = Date.now()
  const cached = services.servers.cached
  const scan = cached !== undefined && now - cached.at < SERVER_SCAN_TTL_MS ? cached.value : scanServers().catch(() => ({ available: false, servers: [] }))
  if (scan !== cached?.value) services.servers.cached = { at: now, value: scan }
  const { available, servers } = await scan
  return { entries, servers, serversAvailable: available, lastLiveSeq: services.live.lastLiveSeq }
}

function backgroundId(params: Record<string, unknown>): string {
  const id = requireString(params.id, "id")
  if (id.length > 256 || /[\0\r\n]/.test(id)) throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "id is invalid")
  return id
}

function backgroundEntry(services: ControlServices, id: string) {
  const entry = services.live.backgroundEntry(id)
  if (entry === undefined) throw new ControlRpcError("BACKGROUND_NOT_FOUND", 404, "no background task has that id")
  return entry
}

export async function readBackgroundOutput(services: ControlServices, params: Record<string, unknown>) {
  const id = backgroundId(params)
  const maxBytes = parseOptionalBound(params.maxBytes, 1, BACKGROUND_OUTPUT_MAX, "maxBytes") ?? BACKGROUND_OUTPUT_DEFAULT
  backgroundEntry(services, id)
  const read = services.live.backgroundControl(id)?.output
  if (read === undefined) throw new ControlRpcError("BACKGROUND_OUTPUT_UNAVAILABLE", 409, "this task's output stays with the tool that ran it")
  let output: { readonly text: string; readonly truncated: boolean }
  try {
    output = await read(maxBytes)
  } catch {
    throw new ControlRpcError("BACKGROUND_OUTPUT_UNAVAILABLE", 409, "the output could not be read")
  }
  const text = typeof output.text === "string" ? output.text.slice(-maxBytes) : ""
  return { id, text, truncated: output.truncated === true || text.length < (output.text?.length ?? 0) }
}

export async function stopBackground(services: ControlServices, params: Record<string, unknown>) {
  const id = backgroundId(params)
  const entry = backgroundEntry(services, id)
  // Stopping what already ended is a no-op, so a second click or a race with its end is harmless.
  if (entry.status !== "running") return { id, status: entry.status }
  const stop = services.live.backgroundControl(id)?.stop
  if (stop === undefined || !entry.stoppable) {
    throw new ControlRpcError("BACKGROUND_STOP_UNSUPPORTED", 409, entry.stopHint === "turn" ? "this task ends when its turn is stopped" : "this task cannot be stopped from Runrail")
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([stop(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), BACKGROUND_STOP_TIMEOUT_MS) })])
  } catch {
    throw new ControlRpcError("BACKGROUND_STOP_FAILED", 502, "the task could not be stopped")
  } finally {
    clearTimeout(timer)
  }
  return { id, status: services.live.backgroundEntry(id)?.status ?? "unknown" }
}

const BROWSER_CALL_MAX_BYTES = 64 * 1024
const BROWSER_ERROR_STATUS: Readonly<Record<BrowserError["code"], number>> = Object.freeze({
  BROWSER_INVALID_INPUT: 400,
  BROWSER_RESULT_INVALID: 400,
  BROWSER_SITE_REFUSED: 403,
  BROWSER_DENIED: 403,
  BROWSER_REQUEST_NOT_FOUND: 404,
  BROWSER_OFF: 409,
  BROWSER_CLOSED: 409,
  BROWSER_BUSY: 429,
  BROWSER_FAILED: 502,
  BROWSER_TIMEOUT: 504,
})

export function parseBrowserTools(value: RunrailControlRpcServerOptions["browserTools"]): { readonly anySite: boolean; readonly mcpCommand?: readonly string[] } | undefined {
  if (value === undefined) return undefined
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ControlRpcError("CONTROL_SERVER_INVALID", 400, "browser tools option is invalid")
  if (value.anySite !== undefined && typeof value.anySite !== "boolean") throw new ControlRpcError("CONTROL_SERVER_INVALID", 400, "browser tools option is invalid")
  const command = value.mcpCommand
  if (command !== undefined && (!Array.isArray(command) || command.length === 0 || command.length > 4 || command.some((part) => typeof part !== "string" || part.length === 0 || part.length > 1_024 || part.includes("\0"))))
    throw new ControlRpcError("CONTROL_SERVER_INVALID", 400, "browser MCP command is invalid")
  return Object.freeze({ anySite: value.anySite === true, ...(command === undefined ? {} : { mcpCommand: Object.freeze([...command]) }) })
}

function requireBrowser(services: ControlServices): BrowserBridge {
  if (services.browser === undefined) throw new ControlRpcError("CONTROL_CAPABILITY_UNAVAILABLE", 501, "this thread does not let the agent use the browser")
  return services.browser
}

export function browserRpcError(error: unknown): unknown {
  return error instanceof BrowserError ? new ControlRpcError(error.code, BROWSER_ERROR_STATUS[error.code], error.message) : error
}

export function browserPublicError(error: unknown): { readonly code: string; readonly message: string } {
  return publicError(browserRpcError(error))
}

export async function readBrowserCall(request: Request): Promise<{ readonly action: BrowserAction; readonly input: unknown }> {
  const body = await readBoundedBody(request, BROWSER_CALL_MAX_BYTES)
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) as unknown
  } catch {
    throw new BrowserError("BROWSER_INVALID_INPUT", "the call is not valid JSON")
  }
  if (!isRecord(value) || typeof value.action !== "string" || !BROWSER_ACTIONS.has(value.action as BrowserAction)) throw new BrowserError("BROWSER_INVALID_INPUT", "the browser action is unknown")
  return { action: value.action as BrowserAction, input: value.input }
}

/** Claims one announced request; its parameters are what the desktop acts on. */
export function takeBrowserRequest(services: ControlServices, params: Record<string, unknown>) {
  const bridge = requireBrowser(services)
  try {
    const task = bridge.take(params.requestId)
    return { requestId: task.requestId, action: task.action, params: task.params, expiresAt: task.expiresAt, anySite: bridge.anySite }
  } catch (error) {
    throw browserRpcError(error)
  }
}

export function respondToBrowserRequest(services: ControlServices, params: Record<string, unknown>) {
  const bridge = requireBrowser(services)
  try {
    bridge.respond(params.requestId, params.answer)
  } catch (error) {
    throw browserRpcError(error)
  }
  return { ok: true }
}

const THREADS_CALL_MAX_BYTES = 64 * 1024
const THREADS_ERROR_STATUS: Readonly<Record<ThreadsError["code"], number>> = Object.freeze({
  THREADS_INVALID_INPUT: 400,
  THREADS_RESULT_INVALID: 400,
  THREADS_DENIED: 403,
  THREADS_NOT_FOUND: 404,
  THREADS_REQUEST_NOT_FOUND: 404,
  THREADS_OFF: 409,
  THREADS_CLOSED: 409,
  THREADS_BUSY: 429,
  THREADS_LIMIT: 429,
  THREADS_FAILED: 502,
  THREADS_TIMEOUT: 504,
})

export function parseThreadTools(value: RunrailControlRpcServerOptions["threadTools"]): { readonly mcpCommand?: readonly string[] } | undefined {
  if (value === undefined) return undefined
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ControlRpcError("CONTROL_SERVER_INVALID", 400, "thread tools option is invalid")
  const command = value.mcpCommand
  if (command !== undefined && (!Array.isArray(command) || command.length === 0 || command.length > 4 || command.some((part) => typeof part !== "string" || part.length === 0 || part.length > 1_024 || part.includes("\0"))))
    throw new ControlRpcError("CONTROL_SERVER_INVALID", 400, "thread tools MCP command is invalid")
  return Object.freeze(command === undefined ? {} : { mcpCommand: Object.freeze([...command]) })
}

function requireThreads(services: ControlServices): ThreadsBridge {
  if (services.threads === undefined) throw new ControlRpcError("CONTROL_CAPABILITY_UNAVAILABLE", 501, "this thread does not let the agent reach other threads")
  return services.threads
}

export function threadsRpcError(error: unknown): unknown {
  return error instanceof ThreadsError ? new ControlRpcError(error.code, THREADS_ERROR_STATUS[error.code], error.message) : error
}

export async function readThreadsCall(request: Request): Promise<{ readonly action: ThreadsAction; readonly input: unknown }> {
  const body = await readBoundedBody(request, THREADS_CALL_MAX_BYTES)
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) as unknown
  } catch {
    throw new ThreadsError("THREADS_INVALID_INPUT", "the call is not valid JSON")
  }
  if (!isRecord(value) || typeof value.action !== "string" || !THREADS_ACTIONS.has(value.action as ThreadsAction)) throw new ThreadsError("THREADS_INVALID_INPUT", "the thread action is unknown")
  return { action: value.action as ThreadsAction, input: value.input }
}

/** Claims one announced request; its parameters are what the desktop acts on. */
export function takeThreadsRequest(services: ControlServices, params: Record<string, unknown>) {
  const bridge = requireThreads(services)
  try {
    const task = bridge.take(params.requestId)
    return { requestId: task.requestId, action: task.action, params: task.params, expiresAt: task.expiresAt }
  } catch (error) {
    throw threadsRpcError(error)
  }
}

export function respondToThreadsRequest(services: ControlServices, params: Record<string, unknown>) {
  const bridge = requireThreads(services)
  try {
    bridge.respond(params.requestId, params.answer)
  } catch (error) {
    throw threadsRpcError(error)
  }
  return { ok: true }
}

const COMPUTER_CALL_MAX_BYTES = 16 * 1024
const COMPUTER_ERROR_STATUS: Readonly<Record<ComputerError["code"], number>> = Object.freeze({
  COMPUTER_INVALID_INPUT: 400,
  COMPUTER_RESULT_INVALID: 400,
  COMPUTER_DENIED: 403,
  COMPUTER_PERMISSION: 403,
  COMPUTER_NOT_FOUND: 404,
  COMPUTER_REQUEST_NOT_FOUND: 404,
  COMPUTER_OFF: 409,
  COMPUTER_CLOSED: 409,
  COMPUTER_BUSY: 429,
  COMPUTER_FAILED: 502,
  COMPUTER_TIMEOUT: 504,
})

export function parseComputerTools(value: RunrailControlRpcServerOptions["computerTools"]): { readonly mcpCommand?: readonly string[] } | undefined {
  if (value === undefined) return undefined
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ControlRpcError("CONTROL_SERVER_INVALID", 400, "computer tools option is invalid")
  const command = value.mcpCommand
  if (command !== undefined && (!Array.isArray(command) || command.length === 0 || command.length > 4 || command.some((part) => typeof part !== "string" || part.length === 0 || part.length > 1_024 || part.includes("\0"))))
    throw new ControlRpcError("CONTROL_SERVER_INVALID", 400, "computer tools MCP command is invalid")
  return Object.freeze(command === undefined ? {} : { mcpCommand: Object.freeze([...command]) })
}

export const IMAGE_CALL_MAX_BYTES = 16 * 1024
const IMAGE_ERROR_STATUS: Readonly<Record<ImageError["code"], number>> = Object.freeze({
  IMAGE_INVALID_INPUT: 400,
  IMAGE_NO_MODEL: 409,
  IMAGE_REFUSED: 422,
  IMAGE_AUTH_FAILED: 403,
  IMAGE_RATE_LIMITED: 429,
  IMAGE_TIMEOUT: 504,
  IMAGE_UNSUPPORTED: 422,
  IMAGE_FAILED: 502,
})

export function parseImageTools(value: RunrailControlRpcServerOptions["imageTools"]): { readonly mcpCommand?: readonly string[] } | undefined {
  if (value === undefined) return undefined
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ControlRpcError("CONTROL_SERVER_INVALID", 400, "image tools option is invalid")
  const command = value.mcpCommand
  if (command !== undefined && (!Array.isArray(command) || command.length === 0 || command.length > 4 || command.some((part) => typeof part !== "string" || part.length === 0 || part.length > 1_024 || part.includes("\0"))))
    throw new ControlRpcError("CONTROL_SERVER_INVALID", 400, "image tools MCP command is invalid")
  return Object.freeze(command === undefined ? {} : { mcpCommand: Object.freeze([...command]) })
}

export function imageRpcError(error: unknown): unknown {
  return error instanceof ImageError ? new ControlRpcError(error.code, IMAGE_ERROR_STATUS[error.code], error.message) : error
}

function requireComputer(services: ControlServices): ComputerBridge {
  if (services.computer === undefined) throw new ControlRpcError("CONTROL_CAPABILITY_UNAVAILABLE", 501, "this thread does not let the agent use the computer")
  return services.computer
}

export function computerRpcError(error: unknown): unknown {
  return error instanceof ComputerError ? new ControlRpcError(error.code, COMPUTER_ERROR_STATUS[error.code], error.message) : error
}

export async function readComputerCall(request: Request): Promise<{ readonly action: ComputerAction; readonly input: unknown }> {
  const body = await readBoundedBody(request, COMPUTER_CALL_MAX_BYTES)
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) as unknown
  } catch {
    throw new ComputerError("COMPUTER_INVALID_INPUT", "the call is not valid JSON")
  }
  if (!isRecord(value) || typeof value.action !== "string" || !COMPUTER_ACTIONS.has(value.action as ComputerAction)) throw new ComputerError("COMPUTER_INVALID_INPUT", "the computer action is unknown")
  return { action: value.action as ComputerAction, input: value.input }
}

/** Claims one announced request; its parameters are what the desktop acts on. */
export function takeComputerRequest(services: ControlServices, params: Record<string, unknown>) {
  const bridge = requireComputer(services)
  try {
    const task = bridge.take(params.requestId)
    return { requestId: task.requestId, action: task.action, params: task.params, expiresAt: task.expiresAt }
  } catch (error) {
    throw computerRpcError(error)
  }
}

export function respondToComputerRequest(services: ControlServices, params: Record<string, unknown>) {
  const bridge = requireComputer(services)
  try {
    bridge.respond(params.requestId, params.answer)
  } catch (error) {
    throw computerRpcError(error)
  }
  return { ok: true }
}

export function validateUnavailableTerminalCapabilities(value: readonly TerminalControlCapability[] | undefined): ReadonlySet<TerminalControlCapability> {
  if (value === undefined) return new Set<TerminalControlCapability>()
  if (!Array.isArray(value) || value.length > 6) throw new ControlRpcError("CONTROL_SERVER_INVALID", 400, "terminal capability policy is invalid")
  const result = new Set<TerminalControlCapability>()
  for (const candidate of value) {
    if (candidate !== "terminal.describe" && candidate !== "terminal.create" && candidate !== "terminal.write" && candidate !== "terminal.read" && candidate !== "terminal.resize" && candidate !== "terminal.close")
      throw new ControlRpcError("CONTROL_SERVER_INVALID", 400, "terminal capability policy is invalid")
    if (result.has(candidate)) throw new ControlRpcError("CONTROL_SERVER_INVALID", 400, "terminal capability policy is invalid")
    result.add(candidate)
  }
  return result
}

export function unavailableTerminalCapabilityStatus(
  capabilities: ReadonlySet<TerminalControlCapability>,
): Partial<Record<TerminalControlCapability, "unavailable">> {
  const result: Partial<Record<TerminalControlCapability, "unavailable">> = {}
  for (const capability of capabilities) result[capability] = "unavailable"
  return result
}

export function capabilityForMethod(method: string): TerminalControlCapability | undefined {
  if (method === "terminal.describe" || method === "terminal.create" || method === "terminal.write" || method === "terminal.read" || method === "terminal.resize" || method === "terminal.close") return method
  return undefined
}

export function unavailableCapabilityError(capability: TerminalControlCapability): ControlRpcError {
  if (capability.startsWith("terminal.")) return new ControlRpcError("CONTROL_TERMINAL_UNAVAILABLE", 501, "terminal bridge is not available for this launch path")
  return new ControlRpcError("CONTROL_CAPABILITY_UNAVAILABLE", 501, "control capability is unavailable for this launch path")
}

export function requireTerminalBridge(bridge: RunrailTerminalBridge | undefined): RunrailTerminalBridge {
  if (bridge === undefined) throw new ControlRpcError("CONTROL_TERMINAL_UNAVAILABLE", 501, "terminal bridge is not configured")
  return bridge
}

export function publicTerminalDescriptor(bridge: RunrailTerminalBridge): Readonly<Record<string, unknown>> {
  return Object.freeze({
    id: bridge.descriptor.id,
    version: bridge.descriptor.version,
    capabilities: Object.freeze([...bridge.descriptor.capabilities]),
  })
}

export function terminalCapabilityStatus(bridge: RunrailTerminalBridge | undefined, capability: RunrailTerminalCapability): "available" | "configurable" | "unavailable" {
  if (bridge === undefined) return "configurable"
  return bridge.descriptor.capabilities.includes(capability) ? "available" : "unavailable"
}

function requireTerminalCapability(bridge: RunrailTerminalBridge, capability: RunrailTerminalCapability): void {
  if (!bridge.descriptor.capabilities.includes(capability))
    throw new ControlRpcError("CONTROL_TERMINAL_CAPABILITY_UNAVAILABLE", 501, `terminal capability '${capability}' is not configured`)
}

export async function createTerminalSession(
  controller: RunrailSessionController,
  bridge: RunrailTerminalBridge,
  params: Record<string, unknown>,
  resolveCwd: (controller: RunrailSessionController, value: unknown) => Promise<string>,
): Promise<RunrailTerminalSession> {
  requireTerminalCapability(bridge, "create")
  const sessionId = requireNativeId(params.sessionId, "terminal session id", 128)
  const cwd = await resolveCwd(controller, params.cwd)
  const cols = parseOptionalBound(params.cols, 1, 4_096, "cols") ?? 120
  const rows = parseOptionalBound(params.rows, 1, 4_096, "rows") ?? 40
  return normalizeTerminalSession(await invokeTerminal(() => bridge.create({ sessionId, cwd, cols, rows })), sessionId)
}

export async function writeTerminalInput(bridge: RunrailTerminalBridge, params: Record<string, unknown>): Promise<{ readonly acceptedBytes: number }> {
  requireTerminalCapability(bridge, "write")
  const sessionId = requireNativeId(params.sessionId, "terminal session id", 128)
  const data = requireBoundedString(params.data, "data", RUNRAIL_TERMINAL_MAX_INPUT_BYTES)
  const bytes = Buffer.byteLength(data, "utf8")
  if (bytes > RUNRAIL_TERMINAL_MAX_INPUT_BYTES) throw new ControlRpcError("CONTROL_TERMINAL_LIMIT", 413, "terminal input exceeds its byte limit")
  const result = await invokeTerminal(() => bridge.write({ sessionId, data }))
  if (!isRecord(result) || typeof result.acceptedBytes !== "number" || !Number.isSafeInteger(result.acceptedBytes) || result.acceptedBytes < 0 || result.acceptedBytes > bytes)
    throw new ControlRpcError("CONTROL_TERMINAL_INVALID", 502, "terminal bridge returned an invalid write result")
  return Object.freeze({ acceptedBytes: result.acceptedBytes })
}

export async function readTerminalOutput(bridge: RunrailTerminalBridge, params: Record<string, unknown>): Promise<RunrailTerminalReadResult> {
  requireTerminalCapability(bridge, "read")
  const sessionId = requireNativeId(params.sessionId, "terminal session id", 128)
  const afterSeq = parseOptionalBound(params.afterSeq, -1, 2_000_000_000, "afterSeq") ?? -1
  const maxBytes = parseOptionalBound(params.maxBytes, 1, RUNRAIL_TERMINAL_MAX_OUTPUT_BYTES, "maxBytes") ?? 64 * 1024
  const maxChunks = parseOptionalBound(params.maxChunks, 1, 2_048, "maxChunks") ?? 256
  const result = await invokeTerminal(() => bridge.read({ sessionId, afterSeq, maxBytes, maxChunks }))
  return normalizeTerminalReadResult(result, maxBytes, maxChunks, sessionId)
}

export async function resizeTerminal(bridge: RunrailTerminalBridge, params: Record<string, unknown>): Promise<RunrailTerminalSession> {
  requireTerminalCapability(bridge, "resize")
  const sessionId = requireNativeId(params.sessionId, "terminal session id", 128)
  const cols = parseRequiredBound(params.cols, 1, 4_096, "cols")
  const rows = parseRequiredBound(params.rows, 1, 4_096, "rows")
  return normalizeTerminalSession(await invokeTerminal(() => bridge.resize({ sessionId, cols, rows })), sessionId)
}

export async function closeTerminal(bridge: RunrailTerminalBridge, params: Record<string, unknown>): Promise<RunrailTerminalSession> {
  requireTerminalCapability(bridge, "close")
  const sessionId = requireNativeId(params.sessionId, "terminal session id", 128)
  return normalizeTerminalSession(await invokeTerminal(() => bridge.close({ sessionId })), sessionId)
}

async function invokeTerminal<T>(operation: () => T | PromiseLike<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof ControlRpcError) throw error
    throw new ControlRpcError("CONTROL_TERMINAL_FAILED", 502, "terminal bridge operation failed")
  }
}

function normalizeTerminalSession(value: unknown, expectedSessionId?: string): RunrailTerminalSession {
  if (!isRecord(value)) throw new ControlRpcError("CONTROL_TERMINAL_INVALID", 502, "terminal bridge returned an invalid session")
  const sessionId = requireNativeId(value.sessionId, "terminal session id", 128)
  if (expectedSessionId !== undefined && sessionId !== expectedSessionId)
    throw new ControlRpcError("CONTROL_TERMINAL_INVALID", 502, "terminal bridge returned the wrong session")
  const cols = parseRequiredBound(value.cols, 1, 4_096, "cols")
  const rows = parseRequiredBound(value.rows, 1, 4_096, "rows")
  const status = parseScalarEnum(value.status, ["running", "closed"] as const, "terminal status")
  if (status === undefined) throw new ControlRpcError("CONTROL_TERMINAL_INVALID", 502, "terminal bridge returned an invalid status")
  return Object.freeze({ sessionId, cols, rows, status })
}

function normalizeTerminalReadResult(value: unknown, maxBytes: number, maxChunks: number, expectedSessionId: string): RunrailTerminalReadResult {
  if (!isRecord(value) || !Array.isArray(value.chunks)) throw new ControlRpcError("CONTROL_TERMINAL_INVALID", 502, "terminal bridge returned invalid output")
  if (value.chunks.length > maxChunks) throw new ControlRpcError("CONTROL_TERMINAL_LIMIT", 413, "terminal output chunk count exceeds its limit")
  const chunks: RunrailTerminalChunk[] = []
  let bytes = 0
  for (const item of value.chunks) {
    if (!isRecord(item)) throw new ControlRpcError("CONTROL_TERMINAL_INVALID", 502, "terminal output chunk is invalid")
    const seq = parseRequiredBound(item.seq, 0, 2_000_000_000, "terminal output sequence")
    const data = requireBoundedString(item.data, "terminal output", maxBytes)
    bytes += Buffer.byteLength(data, "utf8")
    if (bytes > maxBytes) throw new ControlRpcError("CONTROL_TERMINAL_LIMIT", 413, "terminal output exceeds its byte limit")
    chunks.push(Object.freeze({ seq, data }))
  }
  const nextSeq = parseRequiredBound(value.nextSeq, 0, 2_000_000_000, "terminal next sequence")
  const closed = requireBoolean(value.closed, "terminal closed")
  return Object.freeze({ session: normalizeTerminalSession(value.session, expectedSessionId), chunks: Object.freeze(chunks), nextSeq, closed })
}
