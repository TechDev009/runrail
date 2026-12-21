import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { OrcaPluginError } from "./errors.ts"
import { ORCA_EXECUTION_PROFILES, validateOrcaRelativePath, type OrcaCompatibilityLevel, type OrcaExecutionProfile } from "./manifest.ts"

const MAX_CATALOG_BYTES = 4 * 1024 * 1024
const FETCH_TIMEOUT_MS = 15_000
const MAX_CUSTOM_CATALOGS = 16
const MAX_SEARCH_RESULTS = 50
const DEFAULT_SEARCH_SIZE = 20

export interface OrcaCatalogSource {
  readonly id: string
  readonly name: string
  readonly url: string
  readonly ref: string
  readonly builtIn: boolean
}

export interface OrcaCatalogRelease {
  readonly version: string
  readonly commit: string
  readonly contentHash: string
  readonly execution?: OrcaExecutionProfile
  readonly minOrca?: string
  readonly contributions: readonly string[]
  readonly capabilities: readonly string[]
}

export interface OrcaCatalogPlugin {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly catalogId: string
  readonly catalogName: string
  readonly categories: readonly string[]
  readonly source: {
    readonly kind: "git"
    readonly url: string
    readonly ref?: string
    readonly path?: string
  }
  readonly latest: OrcaCatalogRelease
  readonly compatibility: OrcaCompatibilityLevel
  readonly compatibilityReason?: string
}

export interface OrcaCatalogSearchResult {
  readonly total: number
  readonly plugins: readonly OrcaCatalogPlugin[]
  readonly catalogs: readonly OrcaCatalogSource[]
}

export const DEFAULT_ORCA_CATALOGS: readonly OrcaCatalogSource[] = Object.freeze([
  Object.freeze({
    id: "stablyai-official",
    name: "Orca Official",
    url: "https://github.com/stablyai/orca-plugins.git",
    ref: "main",
    builtIn: true,
  }),
  Object.freeze({
    id: "stablyai-community",
    name: "Orca Community",
    url: "https://github.com/stablyai/orca-community-plugins.git",
    ref: "main",
    builtIn: true,
  }),
])

const SAFE_CATALOG_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i
const SAFE_PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/i
const SAFE_COMMIT = /^[0-9a-f]{7,64}$/i
const SAFE_HASH = /^(?:sha256:)?[0-9a-f]{64}$/i
const SAFE_REF = /^[A-Za-z0-9._/-]{1,128}$/

export function defaultOrcaCatalogsFile(): string {
  return join(homedir(), ".runrail", "orca-catalogs.json")
}

export async function listOrcaCatalogs(configPath = defaultOrcaCatalogsFile()): Promise<readonly OrcaCatalogSource[]> {
  const custom = await readCustomCatalogs(configPath)
  return Object.freeze([...DEFAULT_ORCA_CATALOGS, ...custom])
}

export async function addOrcaCatalog(
  input: { readonly name?: string; readonly url: string; readonly ref?: string },
  configPath = defaultOrcaCatalogsFile(),
): Promise<OrcaCatalogSource> {
  const url = validateGitHttpsUrl(input.url, "catalog url")
  const ref = validateRef(input.ref ?? "main")
  const existing = await readCustomCatalogs(configPath)
  if (existing.length >= MAX_CUSTOM_CATALOGS) {
    throw new OrcaPluginError("ORCA_PLUGIN_LIMIT", "custom catalog limit exceeded")
  }
  const id = deriveCatalogId(url, input.name)
  if (DEFAULT_ORCA_CATALOGS.some((entry) => entry.id === id || entry.url === url) || existing.some((entry) => entry.id === id || entry.url === url)) {
    throw new OrcaPluginError("ORCA_CATALOG_INVALID", "catalog is already configured")
  }
  const name = (input.name?.trim() || id).slice(0, 80)
  const entry: OrcaCatalogSource = Object.freeze({ id, name, url, ref, builtIn: false })
  await writeCustomCatalogs(configPath, [...existing, entry])
  return entry
}

export async function removeOrcaCatalog(id: string, configPath = defaultOrcaCatalogsFile()): Promise<boolean> {
  if (typeof id !== "string" || !SAFE_CATALOG_ID.test(id)) {
    throw new OrcaPluginError("ORCA_CATALOG_INVALID", "catalog id is invalid")
  }
  if (DEFAULT_ORCA_CATALOGS.some((entry) => entry.id === id)) {
    throw new OrcaPluginError("ORCA_CATALOG_INVALID", "built-in catalogs cannot be removed")
  }
  const existing = await readCustomCatalogs(configPath)
  const next = existing.filter((entry) => entry.id !== id)
  if (next.length === existing.length) return false
  await writeCustomCatalogs(configPath, next)
  return true
}

/** Convert a GitHub repo URL to its raw `orca-catalog.json` URL (or keep direct JSON URLs). */
export function catalogJsonUrlFor(source: OrcaCatalogSource): string {
  const trimmed = source.url.trim()
  if (trimmed.endsWith(".json")) return trimmed
  const gh = trimmed.match(/^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/)
  if (gh !== null) {
    return `https://raw.githubusercontent.com/${gh[1]}/${gh[2]}/${encodeURIComponent(source.ref)}/orca-catalog.json`
  }
  throw new OrcaPluginError("ORCA_CATALOG_INVALID", "catalog URL must be a GitHub repository URL or direct https JSON URL")
}

export function parseOrcaCatalog(value: unknown, source: OrcaCatalogSource): readonly OrcaCatalogPlugin[] {
  if (!isRecord(value)) throw new OrcaPluginError("ORCA_CATALOG_INVALID", "catalog root must be an object")
  const rawPlugins = Array.isArray(value.plugins)
    ? value.plugins
    : isRecord(value.plugins)
      ? Object.entries(value.plugins).map(([id, entry]) => (isRecord(entry) ? { id, ...entry } : entry))
      : undefined
  if (rawPlugins === undefined) {
    throw new OrcaPluginError("ORCA_CATALOG_INVALID", "catalog is missing plugins array")
  }

  const results: OrcaCatalogPlugin[] = []
  for (const item of rawPlugins.slice(0, 1_000)) {
    const parsed = parseCatalogPlugin(item, source)
    if (parsed !== undefined) results.push(parsed)
  }
  return Object.freeze(results)
}

export async function searchOrcaCatalogs(options: {
  readonly query?: string
  readonly catalogId?: string
  readonly size?: number
  readonly from?: number
  readonly configPath?: string
  readonly fetchImpl?: typeof fetch
} = {}): Promise<OrcaCatalogSearchResult> {
  const rawQuery = (options.query ?? "").trim()
  if (rawQuery.length > 200 || /[\0\r\n]/.test(rawQuery)) {
    throw new OrcaPluginError("ORCA_CATALOG_INVALID", "search query is invalid")
  }
  const size = boundedInt(options.size, DEFAULT_SEARCH_SIZE, 1, MAX_SEARCH_RESULTS, "size")
  const from = boundedInt(options.from, 0, 0, 10_000, "from")
  const catalogs = await listOrcaCatalogs(options.configPath)
  const selected = options.catalogId === undefined
    ? catalogs
    : catalogs.filter((entry) => entry.id === options.catalogId)

  const fetchFn = options.fetchImpl ?? fetch
  const fetched = await Promise.all(
    selected.map(async (source): Promise<readonly OrcaCatalogPlugin[]> => {
      try {
        const jsonUrl = catalogJsonUrlFor(source)
        const response = await fetchFn(jsonUrl, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        })
        if (!response.ok) return []
        const data = await readBoundedJson(response)
        return parseOrcaCatalog(data, source)
      } catch {
        return []
      }
    }),
  )

  const seen = new Set<string>()
  const all: OrcaCatalogPlugin[] = []
  for (const list of fetched) {
    for (const plugin of list) {
      if (seen.has(plugin.id)) continue
      seen.add(plugin.id)
      all.push(plugin)
    }
  }

  const needle = rawQuery.toLowerCase()
  const filtered = needle.length === 0
    ? all
    : all.filter((plugin) =>
        plugin.id.toLowerCase().includes(needle) ||
        plugin.name.toLowerCase().includes(needle) ||
        (plugin.description?.toLowerCase().includes(needle) ?? false) ||
        plugin.categories.some((cat) => cat.toLowerCase().includes(needle)) ||
        plugin.latest.contributions.some((kind) => kind.toLowerCase().includes(needle)),
      )

  return Object.freeze({
    total: filtered.length,
    plugins: Object.freeze(filtered.slice(from, from + size)),
    catalogs,
  })
}

function parseCatalogPlugin(value: unknown, source: OrcaCatalogSource): OrcaCatalogPlugin | undefined {
  if (!isRecord(value)) return undefined
  const id = typeof value.id === "string" && SAFE_PLUGIN_ID.test(value.id) ? value.id : undefined
  if (id === undefined) return undefined
  const name = typeof value.name === "string" && value.name.trim().length > 0 ? value.name.trim().slice(0, 128) : id
  const description = typeof value.description === "string"
    ? value.description.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 1_024) || undefined
    : undefined
  const categories = Array.isArray(value.categories)
    ? Object.freeze(value.categories.slice(0, 12).filter((cat): cat is string => typeof cat === "string" && cat.length > 0 && cat.length <= 64))
    : Object.freeze([])

  if (!isRecord(value.source) || typeof value.source.url !== "string") return undefined
  let gitUrl: string
  try {
    gitUrl = validateGitHttpsUrl(value.source.url, "source.url")
  } catch {
    return undefined
  }
  const ref = typeof value.source.ref === "string" && SAFE_REF.test(value.source.ref) ? value.source.ref : undefined
  let path: string | undefined
  if (value.source.path !== undefined) {
    try {
      path = validateOrcaRelativePath(value.source.path, "source.path")
    } catch {
      return undefined
    }
  }

  const releases = Array.isArray(value.releases) ? value.releases : []
  let latest: OrcaCatalogRelease | undefined
  for (const rel of releases) {
    const parsedRel = parseRelease(rel)
    if (parsedRel !== undefined) {
      latest = parsedRel
      break
    }
  }
  if (latest === undefined) return undefined

  const { compatibility, reason } = classifyReleaseCompatibility(latest)

  return Object.freeze({
    id,
    name,
    ...(description === undefined ? {} : { description }),
    catalogId: source.id,
    catalogName: source.name,
    categories,
    source: Object.freeze({
      kind: "git" as const,
      url: gitUrl,
      ...(ref === undefined ? {} : { ref }),
      ...(path === undefined ? {} : { path }),
    }),
    latest,
    compatibility,
    ...(reason === undefined ? {} : { compatibilityReason: reason }),
  })
}

function parseRelease(value: unknown): OrcaCatalogRelease | undefined {
  if (!isRecord(value)) return undefined
  const version = typeof value.version === "string" && value.version.length > 0 && value.version.length <= 64 ? value.version : undefined
  const commit = typeof value.commit === "string" && SAFE_COMMIT.test(value.commit) ? value.commit : undefined
  const rawHash = typeof value.contentHash === "string" && SAFE_HASH.test(value.contentHash) ? value.contentHash : undefined
  if (version === undefined || commit === undefined || rawHash === undefined) return undefined
  const contentHash = rawHash.startsWith("sha256:") ? rawHash.slice(7).toLowerCase() : rawHash.toLowerCase()
  const execution = typeof value.execution === "string" && (ORCA_EXECUTION_PROFILES as readonly string[]).includes(value.execution)
    ? (value.execution as OrcaExecutionProfile)
    : undefined
  const minOrca = typeof value.minOrca === "string" && value.minOrca.length <= 64
    ? value.minOrca
    : isRecord(value.engines) && typeof value.engines.orca === "string" && value.engines.orca.length <= 64
      ? value.engines.orca
      : undefined
  const contributions = Array.isArray(value.contributions)
    ? Object.freeze(value.contributions.slice(0, 32).filter((item): item is string => typeof item === "string" && item.length > 0 && item.length <= 64))
    : Object.freeze([])
  const capabilities = Array.isArray(value.capabilities)
    ? Object.freeze(value.capabilities.slice(0, 64).flatMap((item) => {
        const kind = typeof item === "string" ? item : isRecord(item) && typeof item.kind === "string" ? item.kind : undefined
        return kind !== undefined && kind.length > 0 && kind.length <= 64 ? [kind] : []
      }))
    : Object.freeze([])
  return Object.freeze({
    version,
    commit,
    contentHash,
    ...(execution === undefined ? {} : { execution }),
    ...(minOrca === undefined ? {} : { minOrca }),
    contributions,
    capabilities,
  })
}

function classifyReleaseCompatibility(release: OrcaCatalogRelease): { readonly compatibility: OrcaCompatibilityLevel; readonly reason?: string } {
  if (release.execution === "trusted-worker") {
    return { compatibility: "unsupported", reason: "Requires Orca trusted-worker runtime (Tier 3)" }
  }
  if (release.contributions.includes("hooks") || release.contributions.includes("events")) {
    return { compatibility: "unsupported", reason: "Requires Orca worker hooks/events" }
  }
  return { compatibility: "supported" }
}

async function readCustomCatalogs(configPath: string): Promise<OrcaCatalogSource[]> {
  let raw: string
  try {
    raw = await readFile(configPath, "utf8")
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return []
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const result: OrcaCatalogSource[] = []
  for (const item of parsed.slice(0, MAX_CUSTOM_CATALOGS)) {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.name !== "string" || typeof item.url !== "string" || typeof item.ref !== "string") continue
    if (!SAFE_CATALOG_ID.test(item.id) || !SAFE_REF.test(item.ref)) continue
    try {
      result.push(Object.freeze({ id: item.id, name: item.name.slice(0, 80), url: validateGitHttpsUrl(item.url, "url"), ref: item.ref, builtIn: false }))
    } catch {
      // Skip malformed saved entries.
    }
  }
  return result
}

async function writeCustomCatalogs(configPath: string, catalogs: readonly OrcaCatalogSource[]): Promise<void> {
  await mkdir(dirname(configPath), { recursive: true, mode: 0o700 })
  await writeFile(configPath, `${JSON.stringify(catalogs, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
}

function deriveCatalogId(url: string, name?: string): string {
  let path = new URL(url).pathname
  while (path.startsWith("/")) path = path.slice(1)
  if (path.endsWith(".git")) path = path.slice(0, -4)
  while (path.endsWith("/")) path = path.slice(0, -1)
  const base = name?.trim() || path.replaceAll("/", "-")
  let slug = base.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 64)
  while (slug.startsWith("-")) slug = slug.slice(1)
  while (slug.endsWith("-")) slug = slug.slice(0, -1)
  return slug.length > 0 ? slug : "custom-catalog"
}

export function validateGitHttpsUrl(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2_048 || /[\0\r\n\s]/.test(value)) {
    throw new OrcaPluginError("ORCA_CATALOG_INVALID", `${field} is invalid`)
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new OrcaPluginError("ORCA_CATALOG_INVALID", `${field} is not a valid URL`)
  }
  if (parsed.protocol !== "https:" || parsed.username.length > 0 || parsed.password.length > 0) {
    throw new OrcaPluginError("ORCA_CATALOG_INVALID", `${field} must be an https URL without credentials`)
  }
  return parsed.toString()
}

function validateRef(value: unknown): string {
  if (typeof value !== "string" || !SAFE_REF.test(value) || value.startsWith("-") || value.includes("..")) {
    throw new OrcaPluginError("ORCA_CATALOG_INVALID", "catalog ref is invalid")
  }
  return value
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const contentLength = response.headers.get("content-length")
  if (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_CATALOG_BYTES)) {
    throw new OrcaPluginError("ORCA_PLUGIN_LIMIT", "catalog response exceeds size limit")
  }
  const reader = response.body?.getReader()
  if (reader === undefined) throw new OrcaPluginError("ORCA_CATALOG_INVALID", "catalog response has no body")
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let bytes = 0
  let text = ""
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > MAX_CATALOG_BYTES) {
        await reader.cancel()
        throw new OrcaPluginError("ORCA_PLUGIN_LIMIT", "catalog response exceeds size limit")
      }
      text += decoder.decode(chunk.value, { stream: true })
    }
    text += decoder.decode()
  } finally {
    reader.releaseLock()
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new OrcaPluginError("ORCA_CATALOG_INVALID", "catalog response is not valid JSON")
  }
}

function boundedInt(value: number | undefined, fallback: number, min: number, max: number, field: string): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new OrcaPluginError("ORCA_CATALOG_INVALID", `${field} is invalid`)
  }
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
