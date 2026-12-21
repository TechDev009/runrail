import { MCP_SERVER_NAME } from "../behavior/config.ts"

/**
 * Client for the official MCP Registry (`https://registry.modelcontextprotocol.io/v0/servers`)
 * and compatible custom HTTPS registry endpoints.
 */

export const DEFAULT_MCP_REGISTRY_URL = "https://registry.modelcontextprotocol.io/v0/servers"
const MAX_REGISTRY_BYTES = 4 * 1024 * 1024
const FETCH_TIMEOUT_MS = 15_000
const MAX_SEARCH_RESULTS = 50
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

export interface McpRegistryServer {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly version?: string
  readonly transport: "http" | "stdio"
  readonly url?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly envVars: readonly string[]
  readonly sourceUrl?: string
  readonly packageIdentifier?: string
}

export interface McpRegistrySearchResult {
  readonly total: number
  readonly registryUrl: string
  readonly servers: readonly McpRegistryServer[]
}

export interface SearchMcpRegistryOptions {
  readonly query?: string
  readonly size?: number
  readonly from?: number
  readonly registryUrl?: string
  readonly fetchImpl?: typeof fetch
}

export class McpRegistryError extends Error {
  constructor(
    readonly code: "MCP_REGISTRY_INVALID_URL" | "MCP_REGISTRY_FETCH_FAILED" | "MCP_REGISTRY_TOO_LARGE" | "MCP_REGISTRY_INVALID_RESPONSE",
    message: string,
  ) {
    super(message)
    this.name = "McpRegistryError"
  }
}

export function validateMcpRegistryUrl(raw: string): string {
  const trimmed = raw.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new McpRegistryError("MCP_REGISTRY_INVALID_URL", "MCP registry URL is invalid")
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new McpRegistryError("MCP_REGISTRY_INVALID_URL", "MCP registry URL must not contain credentials")
  }
  const loopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]"
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new McpRegistryError("MCP_REGISTRY_INVALID_URL", "MCP registry URL must use https")
  }
  return parsed.href
}

/** Converts a registry identifier like `io.github.org/my-server` into a valid `MCP_SERVER_NAME`. */
export function deriveMcpServerName(raw: string): string {
  const tail = raw.split("/").filter(Boolean).at(-1) ?? raw
  let slug = tail.toLowerCase().replace(/[^a-z0-9_-]+/g, "-")
  let start = 0
  let end = slug.length
  while (start < end && (slug[start] === "-" || slug[start] === "_")) start += 1
  while (end > start && (slug[end - 1] === "-" || slug[end - 1] === "_")) end -= 1
  slug = slug.slice(start, end)
  if (slug.length === 0 || !/^[a-z]/.test(slug)) {
    slug = `mcp-${slug}`.replace(/[^a-z0-9_-]+/g, "-")
  }
  let bounded = slug.slice(0, 32)
  while (bounded.endsWith("-") || bounded.endsWith("_")) bounded = bounded.slice(0, -1)
  return MCP_SERVER_NAME.test(bounded) ? bounded : "mcp-server"
}

export async function searchMcpRegistry(options: SearchMcpRegistryOptions = {}): Promise<McpRegistrySearchResult> {
  const registryUrl = validateMcpRegistryUrl(options.registryUrl ?? DEFAULT_MCP_REGISTRY_URL)
  const fetchImpl = options.fetchImpl ?? fetch
  const size = clampInt(options.size ?? 20, 1, MAX_SEARCH_RESULTS)
  const from = clampInt(options.from ?? 0, 0, 10_000)
  const query = options.query?.trim() ?? ""

  const url = new URL(registryUrl)
  if (query.length > 0) url.searchParams.set("search", query)
  url.searchParams.set("version", "latest")
  url.searchParams.set("limit", String(Math.min(size + from, MAX_SEARCH_RESULTS)))

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  let response: Response
  try {
    response = await fetchImpl(url.href, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: controller.signal,
    })
  } catch (error) {
    throw new McpRegistryError(
      "MCP_REGISTRY_FETCH_FAILED",
      error instanceof Error ? `Could not reach MCP registry: ${error.message}` : "Could not reach MCP registry",
    )
  } finally {
    clearTimeout(timer)
  }

  if (!response.ok) {
    throw new McpRegistryError("MCP_REGISTRY_FETCH_FAILED", `MCP registry returned HTTP ${response.status}`)
  }

  const text = await readBoundedText(response, MAX_REGISTRY_BYTES)
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    throw new McpRegistryError("MCP_REGISTRY_INVALID_RESPONSE", "MCP registry response is not valid JSON")
  }

  const rawEntries = extractServerEntries(payload)
  const latestByName = new Map<string, { readonly entry: McpRegistryServer; readonly isLatest: boolean }>()
  for (const raw of rawEntries) {
    const entry = normalizeRegistryEntry(raw)
    if (entry === undefined) continue
    if (query.length > 0 && !matchesQuery(entry, query)) continue
    const isLatest = extractIsLatest(raw)
    const key = entry.name.toLowerCase()
    const current = latestByName.get(key)
    if (current === undefined || shouldReplaceVersion(current, { entry, isLatest })) {
      latestByName.set(key, { entry, isLatest })
    }
  }
  const normalized = [...latestByName.values()].map((item) => item.entry)

  const page = normalized.slice(from, from + size)
  return Object.freeze({
    total: normalized.length,
    registryUrl,
    servers: Object.freeze(page),
  })
}

function extractIsLatest(raw: unknown): boolean {
  if (!isRecord(raw) || !isRecord(raw._meta)) return false
  const official = raw._meta["io.modelcontextprotocol.registry/official"]
  return isRecord(official) && official.isLatest === true
}

function parseSemverParts(version: string | undefined): readonly number[] | undefined {
  if (version === undefined) return undefined
  const core = version.trim().replace(/^v/i, "").split("-", 1)[0] ?? ""
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(core)
  if (match === null) return undefined
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)]
}

function isNewerVersion(candidate: string | undefined, current: string | undefined): boolean {
  if (candidate === undefined) return false
  if (current === undefined) return true
  const a = parseSemverParts(candidate)
  const b = parseSemverParts(current)
  if (a !== undefined && b !== undefined) {
    for (let i = 0; i < 3; i += 1) {
      if (a[i]! !== b[i]!) return a[i]! > b[i]!
    }
    const aPre = candidate.includes("-")
    const bPre = current.includes("-")
    if (aPre !== bPre) return !aPre
    return false
  }
  return candidate.localeCompare(current, undefined, { numeric: true, sensitivity: "base" }) > 0
}

function shouldReplaceVersion(
  current: { readonly entry: McpRegistryServer; readonly isLatest: boolean },
  candidate: { readonly entry: McpRegistryServer; readonly isLatest: boolean },
): boolean {
  if (candidate.isLatest !== current.isLatest) return candidate.isLatest
  return isNewerVersion(candidate.entry.version, current.entry.version)
}

function extractServerEntries(payload: unknown): readonly unknown[] {
  if (Array.isArray(payload)) return payload
  if (isRecord(payload) && Array.isArray(payload.servers)) return payload.servers
  return []
}

function normalizeRegistryEntry(raw: unknown): McpRegistryServer | undefined {
  if (!isRecord(raw)) return undefined
  const server = isRecord(raw.server) ? raw.server : raw
  const rawName = typeof server.name === "string" ? server.name.trim() : ""
  if (rawName.length === 0) return undefined

  const id = deriveMcpServerName(rawName)
  const description = typeof server.description === "string" && server.description.trim().length > 0
    ? server.description.trim().slice(0, 1_024)
    : undefined
  const version = typeof server.version === "string" && server.version.trim().length > 0
    ? server.version.trim().slice(0, 64)
    : undefined
  const sourceUrl = extractSourceUrl(server)

  // Prefer remote Streamable HTTP entries if present and valid.
  const remotes = Array.isArray(server.remotes) ? server.remotes : []
  for (const remote of remotes) {
    if (!isRecord(remote) || typeof remote.url !== "string") continue
    const remoteUrl = sanitizeHttpsOrLoopbackUrl(remote.url)
    if (remoteUrl === undefined) continue
    const envVars = extractEnvNames(remote.headers)
    return Object.freeze({
      id,
      name: rawName.slice(0, 128),
      ...(description === undefined ? {} : { description }),
      ...(version === undefined ? {} : { version }),
      transport: "http" as const,
      url: remoteUrl,
      envVars,
      ...(sourceUrl === undefined ? {} : { sourceUrl }),
    })
  }

  // Fallback to stdio packages (npm/pypi/oci/etc.).
  const packages = Array.isArray(server.packages) ? server.packages : []
  for (const pkg of packages) {
    if (!isRecord(pkg)) continue
    const identifier = typeof pkg.identifier === "string" ? pkg.identifier.trim() : ""
    const registryType = typeof pkg.registryType === "string"
      ? pkg.registryType.trim().toLowerCase()
      : (typeof pkg.registry_type === "string" ? pkg.registry_type.trim().toLowerCase() : "")
    if (identifier.length === 0) continue

    const envVars = extractEnvNames(pkg.environmentVariables ?? pkg.environment_variables)
    let command = "npx"
    let args: string[] = ["-y", identifier]
    if (registryType === "pypi") {
      command = "uvx"
      args = [identifier]
    } else if (registryType === "oci" || registryType === "docker") {
      command = "docker"
      args = ["run", "-i", "--rm", identifier]
    }
    return Object.freeze({
      id,
      name: rawName.slice(0, 128),
      ...(description === undefined ? {} : { description }),
      ...(version === undefined ? {} : { version }),
      transport: "stdio" as const,
      command,
      args: Object.freeze(args),
      envVars,
      ...(sourceUrl === undefined ? {} : { sourceUrl }),
      packageIdentifier: identifier.slice(0, 256),
    })
  }

  // Handle direct command/url flat entries (custom registries).
  if (typeof server.url === "string") {
    const safeUrl = sanitizeHttpsOrLoopbackUrl(server.url)
    if (safeUrl !== undefined) {
      return Object.freeze({
        id,
        name: rawName.slice(0, 128),
        ...(description === undefined ? {} : { description }),
        ...(version === undefined ? {} : { version }),
        transport: "http" as const,
        url: safeUrl,
        envVars: extractEnvNames(server.envVars ?? server.env),
        ...(sourceUrl === undefined ? {} : { sourceUrl }),
      })
    }
  }
  if (typeof server.command === "string" && server.command.trim().length > 0) {
    const rawArgs = Array.isArray(server.args)
      ? server.args.filter((item): item is string => typeof item === "string" && !item.includes("\0")).slice(0, 32)
      : []
    return Object.freeze({
      id,
      name: rawName.slice(0, 128),
      ...(description === undefined ? {} : { description }),
      ...(version === undefined ? {} : { version }),
      transport: "stdio" as const,
      command: server.command.trim().slice(0, 256),
      args: Object.freeze(rawArgs),
      envVars: extractEnvNames(server.envVars ?? server.env),
      ...(sourceUrl === undefined ? {} : { sourceUrl }),
    })
  }

  return undefined
}

function extractSourceUrl(server: Record<string, unknown>): string | undefined {
  if (isRecord(server.repository) && typeof server.repository.url === "string") {
    return sanitizeHttpsOrLoopbackUrl(server.repository.url)
  }
  if (typeof server.websiteUrl === "string") return sanitizeHttpsOrLoopbackUrl(server.websiteUrl)
  return undefined
}

function extractEnvNames(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return Object.freeze([])
  const names = new Set<string>()
  for (const item of value) {
    if (typeof item === "string" && ENV_NAME_RE.test(item)) {
      names.add(item)
    } else if (isRecord(item) && typeof item.name === "string" && ENV_NAME_RE.test(item.name)) {
      names.add(item.name)
    }
    if (names.size >= 16) break
  }
  return Object.freeze([...names])
}

function sanitizeHttpsOrLoopbackUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw.trim())
    if (parsed.username.length > 0 || parsed.password.length > 0) return undefined
    const loopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]"
    if (parsed.protocol === "https:" || (parsed.protocol === "http:" && loopback)) return parsed.href
    return undefined
  } catch {
    return undefined
  }
}

function matchesQuery(entry: McpRegistryServer, query: string): boolean {
  const needle = query.toLowerCase()
  return (
    entry.id.toLowerCase().includes(needle)
    || entry.name.toLowerCase().includes(needle)
    || (entry.description?.toLowerCase().includes(needle) ?? false)
    || (entry.packageIdentifier?.toLowerCase().includes(needle) ?? false)
  )
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "0")
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new McpRegistryError("MCP_REGISTRY_TOO_LARGE", "MCP registry response exceeds size limit")
  }
  const reader = response.body?.getReader()
  if (reader === undefined) return await response.text()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined)
      throw new McpRegistryError("MCP_REGISTRY_TOO_LARGE", "MCP registry response exceeds size limit")
    }
    chunks.push(value)
  }
  return new TextDecoder("utf-8").decode(Buffer.concat(chunks))
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, Math.trunc(value)))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
