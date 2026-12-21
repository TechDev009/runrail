import { createHash } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

/**
 * Git/JSON catalog management for `SKILL.md` skill packs.
 * Mirrors `src/plugins/orca/catalog.ts` security invariants:
 * - HTTPS-only URLs without embedded credentials
 * - Bounded JSON responses and request timeouts
 * - No symlink or local code execution during discovery
 */

const MAX_CATALOG_BYTES = 4 * 1024 * 1024
const FETCH_TIMEOUT_MS = 15_000
const MAX_CATALOGS = 32
const SKILL_ID_RE = /^[a-z][a-z0-9._:-]{0,127}$/i

export interface SkillCatalogSource {
  readonly id: string
  readonly name: string
  readonly url: string
  readonly ref: string
  readonly builtIn: boolean
}

export interface SkillCatalogEntry {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly catalogId: string
  readonly catalogName: string
  readonly tags: readonly string[]
  readonly version?: string
  readonly hasScripts?: boolean
  readonly source: {
    readonly kind: "git" | "local"
    readonly url?: string
    readonly ref?: string
    readonly path?: string
  }
}

export interface SkillCatalogSearchResult {
  readonly total: number
  readonly skills: readonly SkillCatalogEntry[]
  readonly catalogs: readonly SkillCatalogSource[]
}

export const DEFAULT_SKILL_CATALOGS: readonly SkillCatalogSource[] = Object.freeze([])

export class SkillCatalogError extends Error {
  constructor(
    readonly code: "SKILL_CATALOG_INVALID" | "SKILL_CATALOG_NOT_FOUND" | "SKILL_CATALOG_FETCH_FAILED",
    message: string,
  ) {
    super(message)
    this.name = "SkillCatalogError"
  }
}

export function defaultSkillCatalogsFile(): string {
  return join(homedir(), ".runrail", "skill-catalogs.json")
}

export function validateSkillGitHttpsUrl(raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new SkillCatalogError("SKILL_CATALOG_INVALID", "Catalog URL is invalid")
  }
  if (parsed.protocol !== "https:" || parsed.username.length > 0 || parsed.password.length > 0) {
    throw new SkillCatalogError("SKILL_CATALOG_INVALID", "Catalog URL must use https without credentials")
  }
  return parsed.href
}

export function skillCatalogJsonUrlFor(source: SkillCatalogSource): string {
  const url = source.url.trim()
  if (url.endsWith(".json")) return validateSkillGitHttpsUrl(url)
  const parsed = new URL(validateSkillGitHttpsUrl(url))
  const host = parsed.hostname.toLowerCase()
  const parts = parsed.pathname.replace(/\.git$/i, "").split("/").filter(Boolean)
  if (host === "github.com" && parts.length >= 2) {
    return `https://raw.githubusercontent.com/${parts[0]}/${parts[1]}/${encodeURIComponent(source.ref)}/catalog.json`
  }
  let base = url
  while (base.endsWith("/")) base = base.slice(0, -1)
  return `${base}/catalog.json`
}

export async function listSkillCatalogs(configPath = defaultSkillCatalogsFile()): Promise<readonly SkillCatalogSource[]> {
  const custom = await readCustomCatalogs(configPath)
  const merged = new Map<string, SkillCatalogSource>()
  for (const cat of DEFAULT_SKILL_CATALOGS) merged.set(cat.id, cat)
  for (const cat of custom) merged.set(cat.id, cat)
  return Object.freeze([...merged.values()])
}

export async function addSkillCatalog(
  input: { readonly url: string; readonly name?: string; readonly ref?: string },
  configPath = defaultSkillCatalogsFile(),
): Promise<SkillCatalogSource> {
  const url = validateSkillGitHttpsUrl(input.url)
  const ref = input.ref?.trim() || "main"
  if (ref.length > 128 || /[\s\0]/.test(ref)) {
    throw new SkillCatalogError("SKILL_CATALOG_INVALID", "Catalog ref is invalid")
  }
  const existing = await readCustomCatalogs(configPath)
  if (existing.length >= MAX_CATALOGS) {
    throw new SkillCatalogError("SKILL_CATALOG_INVALID", `At most ${MAX_CATALOGS} custom skill catalogs are supported`)
  }
  const id = `cat-${createHash("sha256").update(`${url}#${ref}`).digest("hex").slice(0, 12)}`
  const derivedName = new URL(url).pathname.split("/").filter(Boolean).slice(-2).join("/") || new URL(url).hostname
  const entry: SkillCatalogSource = Object.freeze({
    id,
    name: (input.name?.trim() || derivedName).slice(0, 128),
    url,
    ref,
    builtIn: false,
  })
  const next = [...existing.filter((item) => item.id !== id), entry]
  await writeCustomCatalogs(configPath, next)
  return entry
}

export async function removeSkillCatalog(id: string, configPath = defaultSkillCatalogsFile()): Promise<boolean> {
  const existing = await readCustomCatalogs(configPath)
  const next = existing.filter((item) => item.id !== id)
  if (next.length === existing.length) return false
  await writeCustomCatalogs(configPath, next)
  return true
}

export function parseSkillCatalog(payload: unknown, catalog: SkillCatalogSource): readonly SkillCatalogEntry[] {
  const list = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.skills)
      ? payload.skills
      : []
  const out: SkillCatalogEntry[] = []
  for (const raw of list) {
    if (!isRecord(raw)) continue
    const id = typeof raw.id === "string" ? raw.id.trim() : ""
    if (!SKILL_ID_RE.test(id)) continue
    const name = typeof raw.name === "string" && raw.name.trim().length > 0 ? raw.name.trim().slice(0, 128) : id
    const description = typeof raw.description === "string" && raw.description.trim().length > 0
      ? raw.description.trim().slice(0, 1_024)
      : undefined
    const version = typeof raw.version === "string" && raw.version.trim().length > 0
      ? raw.version.trim().slice(0, 64)
      : undefined
    const tags = Array.isArray(raw.tags)
      ? raw.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim().slice(0, 48)).slice(0, 16)
      : []
    const hasScripts = typeof raw.hasScripts === "boolean" ? raw.hasScripts : undefined
    const src = isRecord(raw.source) ? raw.source : undefined
    const kind = src?.kind === "local" ? "local" : "git"
    const sourceUrl = kind === "git"
      ? (typeof src?.url === "string" ? safeHttpsUrl(src.url) : safeHttpsUrl(catalog.url))
      : undefined
    const sourceRef = kind === "git"
      ? (typeof src?.ref === "string" && src.ref.trim().length > 0 ? src.ref.trim().slice(0, 128) : catalog.ref)
      : undefined
    const sourcePath = typeof src?.path === "string" && src.path.trim().length > 0 && !src.path.includes("..") && !src.path.startsWith("/")
      ? src.path.trim().slice(0, 256)
      : undefined

    out.push(Object.freeze({
      id,
      name,
      ...(description === undefined ? {} : { description }),
      catalogId: catalog.id,
      catalogName: catalog.name,
      tags: Object.freeze(tags),
      ...(version === undefined ? {} : { version }),
      ...(hasScripts === undefined ? {} : { hasScripts }),
      source: Object.freeze({
        kind,
        ...(sourceUrl === undefined ? {} : { url: sourceUrl }),
        ...(sourceRef === undefined ? {} : { ref: sourceRef }),
        ...(sourcePath === undefined ? {} : { path: sourcePath }),
      }),
    }))
  }
  return Object.freeze(out)
}

export async function searchSkillCatalogs(options: {
  readonly query?: string
  readonly catalogId?: string
  readonly size?: number
  readonly from?: number
  readonly configPath?: string
  readonly fetchImpl?: typeof fetch
} = {}): Promise<SkillCatalogSearchResult> {
  const catalogs = await listSkillCatalogs(options.configPath)
  const selected = options.catalogId === undefined
    ? catalogs
    : catalogs.filter((cat) => cat.id === options.catalogId)
  const fetchImpl = options.fetchImpl ?? fetch
  const query = options.query?.trim().toLowerCase() ?? ""
  const size = clampInt(options.size ?? 20, 1, 50)
  const from = clampInt(options.from ?? 0, 0, 10_000)

  const collected: SkillCatalogEntry[] = []
  const seen = new Set<string>()
  for (const catalog of selected) {
    const jsonUrl = skillCatalogJsonUrlFor(catalog)
    const entries = await fetchCatalogEntries(jsonUrl, catalog, fetchImpl)
    for (const entry of entries) {
      if (query.length > 0 && !matchesSkillQuery(entry, query)) continue
      const key = `${entry.catalogId}:${entry.id}`
      if (seen.has(key)) continue
      seen.add(key)
      collected.push(entry)
    }
  }

  return Object.freeze({
    total: collected.length,
    skills: Object.freeze(collected.slice(from, from + size)),
    catalogs,
  })
}

async function fetchCatalogEntries(
  url: string,
  catalog: SkillCatalogSource,
  fetchImpl: typeof fetch,
): Promise<readonly SkillCatalogEntry[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  let response: Response
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: controller.signal,
    })
  } catch (error) {
    throw new SkillCatalogError(
      "SKILL_CATALOG_FETCH_FAILED",
      error instanceof Error ? `Could not fetch skill catalog '${catalog.name}': ${error.message}` : `Could not fetch skill catalog '${catalog.name}'`,
    )
  } finally {
    clearTimeout(timer)
  }
  if (!response.ok) {
    throw new SkillCatalogError("SKILL_CATALOG_FETCH_FAILED", `Skill catalog '${catalog.name}' returned HTTP ${response.status}`)
  }
  const text = await readBoundedText(response, MAX_CATALOG_BYTES)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new SkillCatalogError("SKILL_CATALOG_INVALID", `Skill catalog '${catalog.name}' is not valid JSON`)
  }
  return parseSkillCatalog(parsed, catalog)
}

function matchesSkillQuery(entry: SkillCatalogEntry, needle: string): boolean {
  return (
    entry.id.toLowerCase().includes(needle)
    || entry.name.toLowerCase().includes(needle)
    || (entry.description?.toLowerCase().includes(needle) ?? false)
    || entry.tags.some((tag) => tag.toLowerCase().includes(needle))
  )
}

async function readCustomCatalogs(configPath: string): Promise<SkillCatalogSource[]> {
  let raw: string
  try {
    raw = await readFile(configPath, "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!isRecord(parsed) || !Array.isArray(parsed.catalogs)) return []
    const out: SkillCatalogSource[] = []
    for (const item of parsed.catalogs) {
      if (!isRecord(item)) continue
      if (typeof item.id !== "string" || typeof item.name !== "string" || typeof item.url !== "string") continue
      const url = safeHttpsUrl(item.url)
      if (url === undefined) continue
      out.push(Object.freeze({
        id: item.id,
        name: item.name,
        url,
        ref: typeof item.ref === "string" && item.ref.trim().length > 0 ? item.ref.trim() : "main",
        builtIn: false,
      }))
    }
    return out
  } catch {
    return []
  }
}

async function writeCustomCatalogs(configPath: string, catalogs: readonly SkillCatalogSource[]): Promise<void> {
  await mkdir(dirname(configPath), { recursive: true })
  const tmp = `${configPath}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, `${JSON.stringify({ version: 1, catalogs }, null, 2)}\n`, "utf8")
  await rename(tmp, configPath)
}

function safeHttpsUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol === "https:" && parsed.username.length === 0 && parsed.password.length === 0) return parsed.href
    return undefined
  } catch {
    return undefined
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "0")
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new SkillCatalogError("SKILL_CATALOG_INVALID", "Skill catalog exceeds size limit")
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
      throw new SkillCatalogError("SKILL_CATALOG_INVALID", "Skill catalog exceeds size limit")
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
