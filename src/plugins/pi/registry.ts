import { spawn } from "node:child_process"
import { lstat, open, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, extname, isAbsolute, join, relative, sep } from "node:path"
import { discoverPiExtensions } from "./extensions.ts"
import { PiResourceCompatibilityError } from "./errors.ts"

const NPM_SEARCH_URL = "https://registry.npmjs.org/-/v1/search"
const MAX_SEARCH_SIZE = 50
const DEFAULT_SEARCH_SIZE = 20
const SEARCH_TIMEOUT_MS = 15_000
const INSTALL_TIMEOUT_MS = 120_000
const MAX_OUTPUT_CHARS = 32_000
const MAX_REGISTRY_RESPONSE_BYTES = 1_000_000
const MAX_REGISTRY_RESULTS = 50
const MAX_SETTINGS_BYTES = 1_000_000
const MAX_INSTALLED_PACKAGES = 256
const MAX_PACKAGE_META_BYTES = 128 * 1024
const MAX_PACKAGE_EXTENSIONS = 32
const MAX_ICON_BYTES = 64 * 1024
const EXTENSION_FILE_PATTERN = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/
const INDEX_FILENAMES = ["index.ts", "index.tsx", "index.js", "index.jsx", "index.mjs", "index.cjs"] as const
const ICON_MIME_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
}

const SAFE_NPM_NAME = /^(?:@[a-z0-9][a-z0-9._-]{0,127}\/)?[a-z0-9][a-z0-9._-]{0,127}$/i
const SAFE_NPM_VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
const SAFE_NPM_SPEC = /^(?:@[a-z0-9][a-z0-9._-]{0,127}\/)?[a-z0-9][a-z0-9._-]{0,127}(?:@[A-Za-z0-9._+^-]{1,64})?$/i
const SAFE_GIT_URL = /^(?:https:\/\/|git\+https:\/\/|git:\/\/)[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/
const PI_INSTALL_ENV_KEYS = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "TMP", "TEMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "PI_CODING_AGENT_DIR", "SystemRoot", "PATHEXT"] as const

export interface PiRegistryPackageLinks {
  readonly npm?: string
  readonly repository?: string
  readonly homepage?: string
}

export interface PiRegistryPackage {
  readonly name: string
  readonly version: string
  readonly description?: string
  readonly author?: string
  readonly date?: string
  readonly keywords: readonly string[]
  readonly links: PiRegistryPackageLinks
}

export interface PiRegistrySearchResult {
  readonly total: number
  readonly packages: readonly PiRegistryPackage[]
}

export interface InstalledPiPackage {
  readonly source: string
  readonly scope: "project" | "user"
  readonly version?: string
  readonly description?: string
  readonly icon?: string
  readonly extensionPaths?: readonly string[]
}

export interface PiRegistryInstallResult {
  readonly source: string
  readonly output: string
  readonly discovered: readonly string[]
  readonly installedPackages: readonly InstalledPiPackage[]
}

async function readPackagesFromSettings(filePath: string, scope: InstalledPiPackage["scope"]): Promise<InstalledPiPackage[]> {
  let file
  try {
    file = await open(filePath, "r")
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return []
    throw new PiResourceCompatibilityError("PI_RESOURCE_INVALID", "Pi package settings could not be read")
  }

  let raw: string
  try {
    const buffer = Buffer.alloc(MAX_SETTINGS_BYTES + 1)
    let bytesRead = 0
    while (bytesRead < buffer.length) {
      const result = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead)
      if (result.bytesRead === 0) break
      bytesRead += result.bytesRead
    }
    if (bytesRead > MAX_SETTINGS_BYTES) {
      throw new PiResourceCompatibilityError("PI_RESOURCE_LIMIT", "Pi package settings are too large")
    }
    try {
      raw = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead))
    } catch {
      return []
    }
  } finally {
    await file.close()
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return []
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.packages)) return []

  const result: InstalledPiPackage[] = []
  for (const entry of parsed.packages.slice(0, MAX_INSTALLED_PACKAGES)) {
    const sourceValue = typeof entry === "string" ? entry : isRecord(entry) ? entry.source : undefined
    if (typeof sourceValue !== "string") continue
    try {
      result.push({ source: normalizePiPackageSource(sourceValue), scope })
    } catch (error) {
      if (!(error instanceof PiResourceCompatibilityError)) throw error
    }
  }
  return result
}

/** List Pi packages configured in `.pi/settings.json` (project) and `~/.pi/agent/settings.json` (user). */
export async function listInstalledPiPackages(workspaceRoot: string): Promise<readonly InstalledPiPackage[]> {
  if (typeof workspaceRoot !== "string" || !isAbsolute(workspaceRoot) || workspaceRoot.includes("\0")) {
    throw new PiResourceCompatibilityError("PI_RESOURCE_INVALID", "workspace root is invalid")
  }
  const [projectPackages, userPackages] = await Promise.all([
    readPackagesFromSettings(join(workspaceRoot, ".pi", "settings.json"), "project"),
    readPackagesFromSettings(join(homedir(), ".pi", "agent", "settings.json"), "user"),
  ])
  const seen = new Set<string>()
  const merged: InstalledPiPackage[] = []
  for (const pkg of [...projectPackages, ...userPackages]) {
    if (seen.has(pkg.source)) continue
    seen.add(pkg.source)
    merged.push(pkg)
    if (merged.length >= MAX_INSTALLED_PACKAGES) break
  }
  return Promise.all(merged.map((pkg) => enrichInstalledPiPackage(workspaceRoot, pkg)))
}

async function enrichInstalledPiPackage(workspaceRoot: string, pkg: InstalledPiPackage): Promise<InstalledPiPackage> {
  if (!pkg.source.startsWith("npm:")) return pkg
  const raw = pkg.source.slice(4)
  const match = raw.startsWith("@")
    ? raw.match(/^(@[^/]+\/[^@]+)(?:@(.+))?$/)
    : raw.match(/^([^@]+)(?:@(.+))?$/)
  const pkgName = match?.[1]
  if (pkgName === undefined || !SAFE_NPM_NAME.test(pkgName)) return pkg
  const parts = pkgName.split("/")
  const projectPiModules = join(workspaceRoot, ".pi", "npm", "node_modules")
  const projectModules = join(workspaceRoot, "node_modules")
  const userModules = join(homedir(), ".pi", "agent", "npm", "node_modules")
  const candidates = pkg.scope === "project"
    ? [projectPiModules, projectModules, userModules]
    : [userModules, projectPiModules]
  for (const root of candidates) {
    const meta = await readLocalPackageMeta(join(root, ...parts, "package.json"), root)
    if (meta === undefined) continue
    return {
      ...pkg,
      ...(meta.version === undefined ? {} : { version: meta.version }),
      ...(meta.description === undefined ? {} : { description: meta.description }),
      ...(meta.icon === undefined ? {} : { icon: meta.icon }),
      ...(meta.extensionPaths === undefined || meta.extensionPaths.length === 0 ? {} : { extensionPaths: meta.extensionPaths }),
    }
  }
  return pkg
}

async function readLocalPackageMeta(filePath: string, allowedRoot: string): Promise<{ readonly version?: string; readonly description?: string; readonly icon?: string; readonly extensionPaths?: readonly string[] } | undefined> {
  let canonicalPath: string
  try {
    const [canonicalRoot, resolvedPath] = await Promise.all([realpath(allowedRoot), realpath(filePath)])
    const relativePath = relative(canonicalRoot, resolvedPath)
    if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) return undefined
    canonicalPath = resolvedPath
  } catch {
    return undefined
  }
  let file
  try {
    file = await open(canonicalPath, "r")
  } catch {
    return undefined
  }
  let raw: string
  try {
    const buffer = Buffer.alloc(MAX_PACKAGE_META_BYTES + 1)
    let bytesRead = 0
    while (bytesRead < buffer.length) {
      const result = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead)
      if (result.bytesRead === 0) break
      bytesRead += result.bytesRead
    }
    if (bytesRead > MAX_PACKAGE_META_BYTES) return undefined
    raw = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead))
  } catch {
    return undefined
  } finally {
    await file.close()
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const version = boundedText(parsed.version, 64)
  const description = displayText(parsed.description, 320)
  const rawIcon = typeof parsed.icon === "string"
    ? parsed.icon
    : isRecord(parsed.pi) && typeof parsed.pi.icon === "string"
      ? parsed.pi.icon
      : undefined
  const packageDir = dirname(canonicalPath)
  const icon = rawIcon === undefined ? undefined : await resolvePackageIcon(rawIcon, packageDir)
  const extensionPaths = await resolvePackageEntrypoints(parsed, packageDir)
  return {
    ...(version === undefined || !SAFE_NPM_VERSION.test(version) ? {} : { version }),
    ...(description === undefined ? {} : { description }),
    ...(icon === undefined ? {} : { icon }),
    ...(extensionPaths.length === 0 ? {} : { extensionPaths }),
  }
}

async function resolvePackageEntrypoints(parsed: Record<string, unknown>, packageDir: string): Promise<readonly string[]> {
  let canonicalRoot: string
  try {
    canonicalRoot = await realpath(packageDir)
  } catch {
    return []
  }
  const resolveCandidate = async (raw: string): Promise<string | undefined> => {
    const trimmed = raw.trim()
    if (trimmed.length === 0 || trimmed.length > 512 || /[\0\r\n]/.test(trimmed)) return undefined
    if (isAbsolute(trimmed) || trimmed.includes("\\") || trimmed.split("/").includes("..")) return undefined
    let resolvedPath: string
    try {
      resolvedPath = await realpath(join(canonicalRoot, trimmed))
    } catch {
      return undefined
    }
    const relativePath = relative(canonicalRoot, resolvedPath)
    if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) return undefined
    let info
    try {
      info = await lstat(resolvedPath)
    } catch {
      return undefined
    }
    if (info.isFile()) {
      return EXTENSION_FILE_PATTERN.test(resolvedPath) ? resolvedPath : undefined
    }
    if (info.isDirectory()) {
      for (const indexName of INDEX_FILENAMES) {
        try {
          const indexResolved = await realpath(join(resolvedPath, indexName))
          const indexRel = relative(canonicalRoot, indexResolved)
          if (indexRel === ".." || indexRel.startsWith(`..${sep}`) || isAbsolute(indexRel)) continue
          const indexInfo = await lstat(indexResolved)
          if (indexInfo.isFile()) return indexResolved
        } catch {
          // Try next index filename.
        }
      }
    }
    return undefined
  }

  const seen = new Set<string>()
  const resolved: string[] = []
  const declared = isRecord(parsed.pi) && Array.isArray(parsed.pi.extensions) ? parsed.pi.extensions : undefined
  if (declared !== undefined) {
    for (const entry of declared.slice(0, MAX_PACKAGE_EXTENSIONS)) {
      if (typeof entry !== "string") continue
      const match = await resolveCandidate(entry)
      if (match === undefined || seen.has(match)) continue
      seen.add(match)
      resolved.push(match)
    }
    if (resolved.length > 0) return resolved
  }
  if (typeof parsed.main === "string") {
    const mainMatch = await resolveCandidate(parsed.main)
    if (mainMatch !== undefined) return [mainMatch]
  }
  return []
}

async function resolvePackageIcon(raw: string, packageDir: string): Promise<string | undefined> {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 2_048 || /[\0\r\n]/.test(trimmed)) return undefined
  if (trimmed.startsWith("https://")) return httpsUrl(trimmed)
  if (isAbsolute(trimmed) || trimmed.includes("\\") || trimmed.split("/").includes("..")) return undefined
  const mime = ICON_MIME_TYPES[extname(trimmed).toLowerCase()]
  if (mime === undefined) return undefined
  let canonicalIcon: string
  try {
    const [canonicalRoot, resolvedPath] = await Promise.all([realpath(packageDir), realpath(join(packageDir, trimmed))])
    const relativePath = relative(canonicalRoot, resolvedPath)
    if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) return undefined
    canonicalIcon = resolvedPath
  } catch {
    return undefined
  }
  let file
  try {
    file = await open(canonicalIcon, "r")
  } catch {
    return undefined
  }
  try {
    const buffer = Buffer.alloc(MAX_ICON_BYTES + 1)
    let bytesRead = 0
    while (bytesRead < buffer.length) {
      const result = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead)
      if (result.bytesRead === 0) break
      bytesRead += result.bytesRead
    }
    if (bytesRead === 0 || bytesRead > MAX_ICON_BYTES) return undefined
    return `data:${mime};base64,${buffer.subarray(0, bytesRead).toString("base64")}`
  } catch {
    return undefined
  } finally {
    await file.close()
  }
}

/** Search the public npm registry for packages tagged with the `pi-package` keyword. */
export async function searchPiRegistry(options: {
  readonly query?: string
  readonly size?: number
  readonly from?: number
} = {}): Promise<PiRegistrySearchResult> {
  const rawQuery = (options.query ?? "").trim()
  if (rawQuery.length > 200 || /[\0\r\n]/.test(rawQuery)) {
    throw new PiResourceCompatibilityError("PI_RESOURCE_INVALID", "search query is invalid")
  }
  const size = boundedInteger(options.size, DEFAULT_SEARCH_SIZE, 1, MAX_SEARCH_SIZE, "size")
  const from = boundedInteger(options.from, 0, 0, 10_000, "from")
  const text = rawQuery.length > 0 ? `keywords:pi-package ${rawQuery}` : "keywords:pi-package"
  const url = `${NPM_SEARCH_URL}?text=${encodeURIComponent(text)}&size=${String(size)}&from=${String(from)}`

  let response: Response
  try {
    response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
    })
  } catch (error) {
    throw new PiResourceCompatibilityError(
      "PI_RESOURCE_NOT_FOUND",
      error instanceof Error ? `Could not reach npm registry: ${error.message}` : "Could not reach npm registry",
    )
  }
  if (!response.ok) {
    throw new PiResourceCompatibilityError("PI_RESOURCE_NOT_FOUND", `npm registry returned HTTP ${String(response.status)}`)
  }
  return parseRegistrySearchResponse(await readBoundedJson(response))
}

function parseRegistrySearchResponse(value: unknown): PiRegistrySearchResult {
  if (!isRecord(value) || !Array.isArray(value.objects)) {
    throw new PiResourceCompatibilityError("PI_RESOURCE_INVALID", "npm registry response is invalid")
  }
  const packages: PiRegistryPackage[] = []
  for (const entry of value.objects.slice(0, MAX_REGISTRY_RESULTS)) {
    if (!isRecord(entry) || !isRecord(entry.package)) continue
    const pkg = entry.package
    const name = boundedText(pkg.name, 256)
    const version = boundedText(pkg.version, 64)
    if (name === undefined || !SAFE_NPM_NAME.test(name) || version === undefined || !SAFE_NPM_VERSION.test(version)) continue
    const links = isRecord(pkg.links) ? pkg.links : {}
    const publisher = isRecord(pkg.publisher) ? pkg.publisher : undefined
    const authorRecord = isRecord(pkg.author) ? pkg.author : undefined
    const author = displayText(publisher?.username ?? authorRecord?.name, 128)
    const description = displayText(pkg.description, 1_024)
    const date = boundedText(pkg.date, 64)
    const npmLink = httpsUrl(links.npm)
    const repositoryLink = httpsUrl(links.repository)
    const homepageLink = httpsUrl(links.homepage)
    const keywords = Array.isArray(pkg.keywords)
      ? pkg.keywords.slice(0, 16).flatMap((item) => {
          const keyword = boundedText(item, 64)
          return keyword === undefined ? [] : [keyword]
        })
      : []
    packages.push({
      name,
      version,
      ...(description === undefined ? {} : { description }),
      ...(author === undefined ? {} : { author }),
      ...(date === undefined ? {} : { date }),
      keywords,
      links: {
        ...(npmLink === undefined ? {} : { npm: npmLink }),
        ...(repositoryLink === undefined ? {} : { repository: repositoryLink }),
        ...(homepageLink === undefined ? {} : { homepage: homepageLink }),
      },
    })
  }
  return {
    total: typeof value.total === "number" && Number.isSafeInteger(value.total) && value.total >= 0 ? value.total : packages.length,
    packages,
  }
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const contentLength = response.headers.get("content-length")
  if (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_REGISTRY_RESPONSE_BYTES)) {
    throw new PiResourceCompatibilityError("PI_RESOURCE_LIMIT", "npm registry response is too large")
  }
  const reader = response.body?.getReader()
  if (reader === undefined) throw new PiResourceCompatibilityError("PI_RESOURCE_INVALID", "npm registry response has no body")
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let bytes = 0
  let text = ""
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > MAX_REGISTRY_RESPONSE_BYTES) {
        await reader.cancel()
        throw new PiResourceCompatibilityError("PI_RESOURCE_LIMIT", "npm registry response is too large")
      }
      text += decoder.decode(chunk.value, { stream: true })
    }
    text += decoder.decode()
  } catch (error) {
    if (error instanceof PiResourceCompatibilityError) throw error
    throw new PiResourceCompatibilityError("PI_RESOURCE_INVALID", "npm registry response could not be read")
  } finally {
    reader.releaseLock()
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new PiResourceCompatibilityError("PI_RESOURCE_INVALID", "npm registry response is not valid JSON")
  }
}

function boundedInteger(value: number | undefined, fallback: number, minimum: number, maximum: number, field: string): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new PiResourceCompatibilityError("PI_RESOURCE_INVALID", `${field} is invalid`)
  }
  return value
}

function boundedText(value: unknown, maximum: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= maximum && !/[\0\r\n]/.test(value) ? value : undefined
}

function displayText(value: unknown, maximum: number): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maximum)
  return text.length === 0 ? undefined : text
}

function httpsUrl(value: unknown): string | undefined {
  const text = boundedText(value, 2_048)
  if (text === undefined) return undefined
  try {
    const url = new URL(text)
    if (url.protocol !== "https:" || url.username.length > 0 || url.password.length > 0) return undefined
    return url.toString()
  } catch {
    // Invalid registry links are display metadata and can be safely omitted.
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Normalize and validate an npm or git package specifier for `pi install`. */
export function normalizePiPackageSource(raw: string): string {
  if (typeof raw !== "string") {
    throw new PiResourceCompatibilityError("PI_RESOURCE_INVALID", "package source is invalid")
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 512 || /[\0\r\n\s]/.test(trimmed) || trimmed.startsWith("-")) {
    throw new PiResourceCompatibilityError("PI_RESOURCE_INVALID", "package source is invalid")
  }
  if (trimmed.startsWith("npm:")) {
    const spec = trimmed.slice(4)
    if (!SAFE_NPM_SPEC.test(spec)) {
      throw new PiResourceCompatibilityError("PI_RESOURCE_INVALID", "npm package specifier is invalid")
    }
    return `npm:${spec}`
  }
  if (trimmed.startsWith("git:")) {
    const url = trimmed.slice(4)
    if (!SAFE_GIT_URL.test(url)) {
      throw new PiResourceCompatibilityError("PI_RESOURCE_INVALID", "git package URL must use https:// or git://")
    }
    return `git:${url}`
  }
  if (SAFE_GIT_URL.test(trimmed)) return trimmed
  if (SAFE_NPM_SPEC.test(trimmed)) return `npm:${trimmed}`
  throw new PiResourceCompatibilityError("PI_RESOURCE_INVALID", "package source must be an npm package name or https/git URL")
}

/** Install a remote Pi package using the `pi` CLI after explicit user consent. */
export async function installPiPackage(options: {
  readonly workspaceRoot: string
  readonly source: string
  readonly approvalGranted: boolean
}): Promise<PiRegistryInstallResult> {
  if (options.approvalGranted !== true) {
    throw new PiResourceCompatibilityError("PI_RESOURCE_INVALID", "approvalGranted must be true to install a remote Pi package")
  }
  if (typeof options.workspaceRoot !== "string" || !isAbsolute(options.workspaceRoot) || options.workspaceRoot.includes("\0")) {
    throw new PiResourceCompatibilityError("PI_RESOURCE_INVALID", "workspace root is invalid")
  }
  const source = normalizePiPackageSource(options.source)
  const output = await runPiCli(options.workspaceRoot, ["install", "-l", source], "install")
  const [discovered, installedPackages] = await Promise.all([
    discoverPiExtensions(options.workspaceRoot),
    listInstalledPiPackages(options.workspaceRoot),
  ])
  return { source, output, discovered, installedPackages }
}

/** Uninstall a Pi package using the `pi` CLI after explicit user consent. */
export async function uninstallPiPackage(options: {
  readonly workspaceRoot: string
  readonly source: string
  readonly scope?: "project" | "user"
  readonly approvalGranted: boolean
}): Promise<PiRegistryInstallResult> {
  if (options.approvalGranted !== true) {
    throw new PiResourceCompatibilityError("PI_RESOURCE_INVALID", "approvalGranted must be true to uninstall a Pi package")
  }
  if (typeof options.workspaceRoot !== "string" || !isAbsolute(options.workspaceRoot) || options.workspaceRoot.includes("\0")) {
    throw new PiResourceCompatibilityError("PI_RESOURCE_INVALID", "workspace root is invalid")
  }
  if (options.scope !== undefined && options.scope !== "project" && options.scope !== "user") {
    throw new PiResourceCompatibilityError("PI_RESOURCE_INVALID", "package scope is invalid")
  }
  const source = normalizePiPackageSource(options.source)
  const scope = options.scope ?? "project"
  const args = scope === "user" ? ["remove", source] : ["remove", "-l", source]
  const output = await runPiCli(options.workspaceRoot, args, "remove")
  const [discovered, installedPackages] = await Promise.all([
    discoverPiExtensions(options.workspaceRoot),
    listInstalledPiPackages(options.workspaceRoot),
  ])
  return { source, output, discovered, installedPackages }
}

/** Run `pi install` or `pi remove` in the project directory with bounded output and timeout. */
function runPiCli(cwd: string, args: readonly string[], action: "install" | "remove"): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("pi", args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: piInstallEnvironment(process.env),
      windowsHide: true,
    })
    let combined = ""
    const append = (chunk: Buffer): void => {
      if (combined.length >= MAX_OUTPUT_CHARS) return
      combined += chunk.toString("utf8").slice(0, MAX_OUTPUT_CHARS - combined.length)
    }
    const timer = setTimeout(() => {
      child.kill("SIGTERM")
      reject(new PiResourceCompatibilityError("PI_RESOURCE_NOT_FOUND", `pi ${action} timed out after ${String(INSTALL_TIMEOUT_MS / 1000)}s`))
    }, INSTALL_TIMEOUT_MS)
    child.stdout.on("data", append)
    child.stderr.on("data", append)
    child.on("error", (error) => {
      clearTimeout(timer)
      const code = isRecord(error) && typeof error.code === "string" ? error.code : undefined
      const hint = code === "ENOENT"
        ? "The `pi` CLI is not installed or not on PATH."
        : error.message || "Could not start the `pi` CLI."
      reject(new PiResourceCompatibilityError("PI_RESOURCE_NOT_FOUND", hint))
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (code === 0) {
        resolve(combined.trim())
      } else {
        const message = combined.trim() || `pi ${action} exited with code ${String(code ?? "unknown")}`
        reject(new PiResourceCompatibilityError("PI_RESOURCE_INVALID", message.slice(0, 1_024)))
      }
    })
  })
}

function piInstallEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {}
  for (const key of PI_INSTALL_ENV_KEYS) {
    const value = source[key]
    if (typeof value === "string" && value.length > 0 && value.length <= 4_096 && !value.includes("\0")) result[key] = value
  }
  return result
}
