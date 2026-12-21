import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { cp, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import {
  orcaHarnessesFromPlugins,
  orcaMcpServersFromPlugins,
  orcaPanelsFromPlugins,
  orcaSyntaxesFromPlugins,
  orcaThemesFromPlugins,
  type InstalledOrcaPluginRecord,
  type OrcaPluginHarnessEntry,
  type OrcaPluginMcpEntry,
  type OrcaPluginPanelEntry,
  type OrcaPluginSyntaxEntry,
  type OrcaPluginThemeEntry,
} from "./adapters.ts"
import { validateGitHttpsUrl } from "./catalog.ts"
import { OrcaPluginError } from "./errors.ts"
import {
  classifyOrcaPluginCompatibility,
  ORCA_PLUGIN_MANIFEST_FILE,
  parseOrcaPluginManifestJson,
  validateOrcaRelativePath,
  type OrcaCompatibilityReport,
  type OrcaPluginManifest,
} from "./manifest.ts"

const MAX_ASSET_BYTES = 2 * 1024 * 1024
const MAX_PLUGIN_FILES = 500
const MAX_PLUGIN_TOTAL_BYTES = 25 * 1024 * 1024
const MAX_STORAGE_BYTES = 1 * 1024 * 1024
const MAX_STORAGE_KEYS = 256
const MAX_SCOPE_STATE_BYTES = 2 * 1024 * 1024
const MAX_INSTALLED_PLUGINS = 256
const GIT_TIMEOUT_MS = 60_000
const SAFE_COMMIT_RE = /^[0-9a-f]{7,64}$/i
const SAFE_REF_RE = /^[A-Za-z0-9._/-]{1,128}$/
const SAFE_HASH_RE = /^(?:sha256:)?[0-9a-f]{64}$/i
const SAFE_PLUGIN_ID_RE = /^[a-z][a-z0-9-]{0,63}$/
const SAFE_SETTING_KEY_RE = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/
const RESERVED_PLUGIN_IDS = new Set(["constructor", "prototype", "__proto__"])

export type OrcaInstallSource =
  | {
      readonly kind: "local"
      readonly path: string
    }
  | {
      readonly kind: "git"
      readonly url: string
      readonly ref?: string
      readonly commit?: string
      readonly path?: string
      readonly expectedContentHash?: string
    }

export interface OrcaInstallOptions {
  readonly source: OrcaInstallSource
  readonly scope?: "project" | "user"
  readonly approvalGranted: boolean
  readonly enable?: boolean
}

export interface OrcaInstalledPluginView extends InstalledOrcaPluginRecord {
  readonly compatibility: OrcaCompatibilityReport
  readonly settings: Readonly<Record<string, boolean | string | number>>
}

export interface OrcaPluginStatus {
  readonly plugins: readonly OrcaInstalledPluginView[]
  readonly mcpServers: readonly OrcaPluginMcpEntry[]
  readonly harnesses: readonly OrcaPluginHarnessEntry[]
  readonly themes: readonly OrcaPluginThemeEntry[]
  readonly syntaxes: readonly OrcaPluginSyntaxEntry[]
  readonly panels: readonly OrcaPluginPanelEntry[]
}

export interface OrcaAssetResult {
  readonly pluginId: string
  readonly path: string
  readonly bytes: number
  readonly mediaType: string
  readonly content: string
}

export interface OrcaPanelLoadResult {
  readonly pluginId: string
  readonly panelId: string
  readonly title: string
  readonly entry: string
  readonly html: string
  readonly capabilities: readonly string[]
  readonly settings: Readonly<Record<string, boolean | string | number>>
}

interface PersistedPluginMeta {
  readonly id: string
  readonly enabled: boolean
  readonly contentHash: string
  readonly installedAt: number
  readonly sourceUrl?: string
  readonly commit?: string
}

interface PersistedScopeState {
  readonly version: 1
  readonly plugins: Record<string, PersistedPluginMeta>
  readonly settings: Record<string, Record<string, boolean | string | number>>
}

export interface OrcaPluginStoreOptions {
  readonly workspaceRoot: string
  readonly userRoot?: string
  readonly projectRoot?: string
  readonly gitCommand?: string
}

/** Compute a deterministic SHA-256 content hash over all regular files inside a plugin directory. */
export async function computeOrcaContentHash(dir: string): Promise<string> {
  const rootReal = await realpath(dir)
  const files: string[] = []
  let totalBytes = 0

  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name === ".git") continue
      const fullPath = join(current, entry.name)
      const info = await lstat(fullPath)
      if (info.isSymbolicLink()) {
        throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", `symlinks are not allowed inside Orca plugins (${entry.name})`)
      }
      if (info.isDirectory()) {
        await walk(fullPath)
      } else if (info.isFile()) {
        files.push(fullPath)
        if (files.length > MAX_PLUGIN_FILES) {
          throw new OrcaPluginError("ORCA_PLUGIN_LIMIT", "plugin exceeds maximum file count")
        }
        totalBytes += info.size
        if (totalBytes > MAX_PLUGIN_TOTAL_BYTES) {
          throw new OrcaPluginError("ORCA_PLUGIN_LIMIT", "plugin exceeds maximum total size")
        }
      }
    }
  }

  await walk(rootReal)
  const hash = createHash("sha256")
  for (const file of files) {
    const rel = relative(rootReal, file).split(sep).join("/")
    const content = await readFile(file)
    hash.update(rel, "utf8")
    hash.update("\0", "utf8")
    hash.update(content)
    hash.update("\0", "utf8")
  }
  return hash.digest("hex")
}

export class OrcaPluginStore {
  readonly workspaceRoot: string
  readonly userRoot: string
  readonly projectRoot: string
  private readonly gitCommand: string

  constructor(options: OrcaPluginStoreOptions) {
    this.workspaceRoot = resolve(options.workspaceRoot)
    this.userRoot = resolve(options.userRoot ?? join(homedir(), ".runrail", "orca-plugins"))
    this.projectRoot = resolve(options.projectRoot ?? join(this.workspaceRoot, ".runrail", "orca-plugins"))
    this.gitCommand = options.gitCommand ?? "git"
  }

  async list(): Promise<readonly OrcaInstalledPluginView[]> {
    const [projectPlugins, userPlugins] = await Promise.all([
      this.readScopePlugins("project"),
      this.readScopePlugins("user"),
    ])
    // Project-scoped plugins take precedence over user-scoped plugins with the same ID.
    const seen = new Set<string>()
    const merged: OrcaInstalledPluginView[] = []
    for (const item of [...projectPlugins, ...userPlugins]) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      merged.push(item)
    }
    return Object.freeze(merged.sort((a, b) => a.id.localeCompare(b.id)))
  }

  async get(pluginId: string): Promise<OrcaInstalledPluginView | undefined> {
    const all = await this.list()
    return all.find((item) => item.id === pluginId)
  }

  async status(): Promise<OrcaPluginStatus> {
    const plugins = await this.list()
    return Object.freeze({
      plugins,
      mcpServers: orcaMcpServersFromPlugins(plugins),
      harnesses: orcaHarnessesFromPlugins(plugins),
      themes: orcaThemesFromPlugins(plugins),
      syntaxes: orcaSyntaxesFromPlugins(plugins),
      panels: orcaPanelsFromPlugins(plugins),
    })
  }

  async install(options: OrcaInstallOptions): Promise<OrcaInstalledPluginView> {
    if (options.approvalGranted !== true) {
      throw new OrcaPluginError("ORCA_PLUGIN_APPROVAL_REQUIRED", "explicit approvalGranted is required to install an Orca plugin")
    }
    const scope = options.scope ?? "project"
    if (scope !== "project" && scope !== "user") {
      throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", "plugin scope is invalid")
    }
    const stagingBase = await mkdtemp(join(tmpdir(), "runrail-orca-stage-"))
    try {
      let stagedDir: string
      let sourceUrl: string | undefined
      let commit: string | undefined

      if (options.source.kind === "local") {
        const rawPath = options.source.path
        if (typeof rawPath !== "string" || rawPath.trim().length === 0 || rawPath.includes("\0")) {
          throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", "local plugin path is invalid")
        }
        const resolved = await realpath(resolve(rawPath)).catch(() => {
          throw new OrcaPluginError("ORCA_PLUGIN_NOT_FOUND", "local plugin directory was not found")
        })
        const info = await stat(resolved)
        if (!info.isDirectory()) {
          throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", "local plugin source must be a directory")
        }
        stagedDir = join(stagingBase, "plugin")
        await cp(resolved, stagedDir, { recursive: true, verbatimSymlinks: true })
        await rm(join(stagedDir, ".git"), { recursive: true, force: true })
      } else {
        sourceUrl = validateGitHttpsUrl(options.source.url, "source.url")
        const ref = options.source.ref
        if (ref !== undefined && (!SAFE_REF_RE.test(ref) || ref.startsWith("-") || ref.includes(".."))) {
          throw new OrcaPluginError("ORCA_INSTALL_FAILED", "git ref is invalid")
        }
        if (options.source.commit !== undefined && !SAFE_COMMIT_RE.test(options.source.commit)) {
          throw new OrcaPluginError("ORCA_INSTALL_FAILED", "git commit SHA is invalid")
        }
        const cloneDir = join(stagingBase, "repo")
        await this.clonePinnedGit(sourceUrl, cloneDir, ref, options.source.commit)
        commit = options.source.commit ?? (await this.readGitHead(cloneDir))
        if (options.source.path !== undefined) {
          const relSubdir = validateOrcaRelativePath(options.source.path, "source.path")
          const subDir = resolve(cloneDir, relSubdir)
          const cloneReal = await realpath(cloneDir)
          const subReal = await realpath(subDir).catch(() => {
            throw new OrcaPluginError("ORCA_PLUGIN_NOT_FOUND", "plugin subdirectory was not found in repository")
          })
          if (subReal !== cloneReal && !subReal.startsWith(`${cloneReal}${sep}`)) {
            throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", "plugin subdirectory escapes repository root")
          }
          stagedDir = join(stagingBase, "plugin")
          await cp(subReal, stagedDir, { recursive: true, verbatimSymlinks: true })
        } else {
          stagedDir = cloneDir
        }
        await rm(join(stagedDir, ".git"), { recursive: true, force: true })
      }

      const manifest = await readManifestFromDir(stagedDir)
      const compatibility = classifyOrcaPluginCompatibility(manifest)
      if (compatibility.level === "unsupported") {
        throw new OrcaPluginError(
          "ORCA_PLUGIN_UNSUPPORTED",
          compatibility.reasons[0] ?? "plugin requires unsupported Orca runtime features",
        )
      }

      const contentHash = await computeOrcaContentHash(stagedDir)
      if (options.source.kind === "git" && options.source.expectedContentHash !== undefined) {
        const expected = normalizeHash(options.source.expectedContentHash)
        if (expected !== contentHash) {
          throw new OrcaPluginError(
            "ORCA_PLUGIN_INTEGRITY_MISMATCH",
            `contentHash mismatch (expected ${expected.slice(0, 12)}, got ${contentHash.slice(0, 12)})`,
          )
        }
      }

      const scopeRoot = this.scopeRoot(scope)
      const pluginsDir = join(scopeRoot, "plugins")
      await mkdir(pluginsDir, { recursive: true, mode: 0o700 })
      const targetDir = join(pluginsDir, manifest.id)
      const backupDir = join(stagingBase, "backup")
      let hadPrevious = false
      if (await pathExists(targetDir)) {
        hadPrevious = true
        await cp(targetDir, backupDir, { recursive: true })
        await rm(targetDir, { recursive: true, force: true })
      }

      try {
        await cp(stagedDir, targetDir, { recursive: true })
        const state = await this.readScopeState(scope)
      if (!Object.hasOwn(state.plugins, manifest.id) && Object.keys(state.plugins).length >= MAX_INSTALLED_PLUGINS) {
        throw new OrcaPluginError("ORCA_PLUGIN_LIMIT", "installed plugin limit exceeded")
      }
        const installedAt = Date.now()
        const enabled = options.enable ?? true
        state.plugins[manifest.id] = {
          id: manifest.id,
          enabled,
          contentHash,
          installedAt,
          ...(sourceUrl === undefined ? {} : { sourceUrl }),
          ...(commit === undefined ? {} : { commit }),
        }
        await this.writeScopeState(scope, state)
        const settings = resolveEffectiveSettings(manifest, state.settings[manifest.id])
        return Object.freeze({
          id: manifest.id,
          scope,
          enabled,
          dir: targetDir,
          contentHash,
          installedAt,
          ...(sourceUrl === undefined ? {} : { sourceUrl }),
          ...(commit === undefined ? {} : { commit }),
          manifest,
          compatibility,
          settings,
        })
      } catch (error) {
        // Roll back to previous version if writing failed.
        await rm(targetDir, { recursive: true, force: true }).catch(() => undefined)
        if (hadPrevious) {
          await cp(backupDir, targetDir, { recursive: true }).catch(() => undefined)
        }
        throw error
      }
    } finally {
      await rm(stagingBase, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  async uninstall(input: { readonly id: string; readonly scope?: "project" | "user"; readonly approvalGranted: boolean }): Promise<{ readonly removed: boolean; readonly id: string; readonly scope: "project" | "user" }> {
    if (input.approvalGranted !== true) {
      throw new OrcaPluginError("ORCA_PLUGIN_APPROVAL_REQUIRED", "explicit approvalGranted is required to uninstall an Orca plugin")
    }
    if (!isSafePluginId(input.id) || (input.scope !== undefined && input.scope !== "project" && input.scope !== "user")) {
      throw new OrcaPluginError("ORCA_PLUGIN_INVALID", "plugin id or scope is invalid")
    }
    const target = await this.findInScope(input.id, input.scope)
    if (target === undefined) {
      throw new OrcaPluginError("ORCA_PLUGIN_NOT_FOUND", `Orca plugin '${input.id}' is not installed`)
    }
    const state = await this.readScopeState(target.scope)
    delete state.plugins[target.id]
    delete state.settings[target.id]
    await this.writeScopeState(target.scope, state)
    await rm(target.dir, { recursive: true, force: true })
    await rm(join(this.scopeRoot(target.scope), "storage", `${target.id}.json`), { force: true }).catch(() => undefined)
    return Object.freeze({ removed: true, id: target.id, scope: target.scope })
  }

  async setEnabled(input: { readonly id: string; readonly enabled: boolean; readonly scope?: "project" | "user"; readonly approvalGranted?: boolean }): Promise<OrcaInstalledPluginView> {
    if (!isSafePluginId(input.id) || typeof input.enabled !== "boolean" || (input.scope !== undefined && input.scope !== "project" && input.scope !== "user")) {
      throw new OrcaPluginError("ORCA_PLUGIN_INVALID", "plugin id, enabled state, or scope is invalid")
    }
    if (input.enabled && input.approvalGranted !== true) {
      throw new OrcaPluginError("ORCA_PLUGIN_APPROVAL_REQUIRED", "explicit approvalGranted is required to enable an Orca plugin")
    }
    const target = await this.findInScope(input.id, input.scope)
    if (target === undefined) {
      throw new OrcaPluginError("ORCA_PLUGIN_NOT_FOUND", `Orca plugin '${input.id}' is not installed`)
    }
    const state = await this.readScopeState(target.scope)
    const meta = state.plugins[target.id]
    if (meta === undefined) {
      throw new OrcaPluginError("ORCA_PLUGIN_NOT_FOUND", `Orca plugin '${input.id}' metadata is missing`)
    }
    state.plugins[target.id] = { ...meta, enabled: input.enabled }
    await this.writeScopeState(target.scope, state)
    return Object.freeze({ ...target, enabled: input.enabled })
  }

  async setSetting(input: { readonly id: string; readonly key: string; readonly value: boolean | string | number; readonly scope?: "project" | "user" }): Promise<Readonly<Record<string, boolean | string | number>>> {
    if (
      !isSafePluginId(input.id) ||
      !SAFE_SETTING_KEY_RE.test(input.key) ||
      (input.scope !== undefined && input.scope !== "project" && input.scope !== "user") ||
      (typeof input.value === "string" && input.value.length > 4_096) ||
      (typeof input.value === "number" && !Number.isFinite(input.value))
    ) {
      throw new OrcaPluginError("ORCA_PLUGIN_INVALID", "plugin setting input is invalid")
    }
    const target = await this.findInScope(input.id, input.scope)
    if (target === undefined) {
      throw new OrcaPluginError("ORCA_PLUGIN_NOT_FOUND", `Orca plugin '${input.id}' is not installed`)
    }
    const schema = target.manifest.contributes.settings.find((item) => item.key === input.key)
    if (schema === undefined) {
      throw new OrcaPluginError("ORCA_PLUGIN_INVALID", `setting '${input.key}' is not declared by plugin '${target.id}'`)
    }
    if (typeof input.value !== schema.type) {
      throw new OrcaPluginError("ORCA_PLUGIN_INVALID", `setting '${input.key}' must be of type ${schema.type}`)
    }
    if (schema.enum !== undefined && !schema.enum.includes(input.value as string | number)) {
      throw new OrcaPluginError("ORCA_PLUGIN_INVALID", `setting '${input.key}' must be one of the allowed enum values`)
    }
    const state = await this.readScopeState(target.scope)
    const current = state.settings[target.id] ?? {}
    state.settings[target.id] = { ...current, [input.key]: input.value }
    await this.writeScopeState(target.scope, state)
    return resolveEffectiveSettings(target.manifest, state.settings[target.id])
  }

  async readAsset(pluginId: string, relativePath: string): Promise<OrcaAssetResult> {
    const plugin = await this.get(pluginId)
    if (plugin === undefined) {
      throw new OrcaPluginError("ORCA_PLUGIN_NOT_FOUND", `Orca plugin '${pluginId}' is not installed`)
    }
    const cleanRel = validateOrcaRelativePath(relativePath, "asset path")
    const rootReal = await realpath(plugin.dir)
    const candidate = resolve(rootReal, cleanRel)
    const targetReal = await realpath(candidate).catch(() => {
      throw new OrcaPluginError("ORCA_PLUGIN_NOT_FOUND", `asset '${cleanRel}' was not found`)
    })
    if (targetReal !== rootReal && !targetReal.startsWith(`${rootReal}${sep}`)) {
      throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", "asset path escapes plugin directory")
    }
    const bytes = await readBoundedRegularFile(targetReal, MAX_ASSET_BYTES, "asset")
    const content = bytes.toString("utf8")
    return Object.freeze({
      pluginId: plugin.id,
      path: cleanRel,
      bytes: bytes.byteLength,
      mediaType: mediaTypeForPath(cleanRel),
      content,
    })
  }

  async loadPanelHtml(pluginId: string, panelId: string): Promise<OrcaPanelLoadResult> {
    const plugin = await this.get(pluginId)
    if (plugin === undefined) {
      throw new OrcaPluginError("ORCA_PLUGIN_NOT_FOUND", `Orca plugin '${pluginId}' is not installed`)
    }
    if (!plugin.enabled) {
      throw new OrcaPluginError("ORCA_PLUGIN_INVALID", `Orca plugin '${pluginId}' is disabled`)
    }
    const panel = plugin.manifest.contributes.panels.find((item) => item.id === panelId)
    if (panel === undefined) {
      throw new OrcaPluginError("ORCA_PLUGIN_NOT_FOUND", `panel '${panelId}' was not found on plugin '${pluginId}'`)
    }
    if (panel.ui !== "html") {
      throw new OrcaPluginError("ORCA_PLUGIN_UNSUPPORTED", `panel '${panelId}' uses Orca headless components renderer which is not supported`)
    }
    const asset = await this.readAsset(plugin.id, panel.entry)
    const ext = extname(panel.entry).toLowerCase()
    let html: string
    if (ext === ".html" || ext === ".htm") {
      html = asset.content
    } else if (ext === ".js" || ext === ".ts" || ext === ".jsx" || ext === ".tsx") {
      const loader = ext === ".tsx" ? "tsx" : ext === ".ts" ? "ts" : ext === ".jsx" ? "jsx" : "js"
      const transpiler = new Bun.Transpiler({ loader })
      const js = transpiler.transformSync(asset.content)
      html = wrapScriptPanelHtml(panel.title, js)
    } else {
      throw new OrcaPluginError("ORCA_PLUGIN_UNSUPPORTED", `panel entry extension '${ext}' is not supported`)
    }
    return Object.freeze({
      pluginId: plugin.id,
      panelId: panel.id,
      title: panel.title,
      entry: panel.entry,
      html,
      capabilities: plugin.manifest.capabilities,
      settings: plugin.settings,
    })
  }

  async readStorage(pluginId: string): Promise<Record<string, unknown>> {
  if (!isSafePluginId(pluginId)) {
    throw new OrcaPluginError("ORCA_PLUGIN_INVALID", "plugin id is invalid")
  }
    const plugin = await this.get(pluginId)
    if (plugin === undefined) {
      throw new OrcaPluginError("ORCA_PLUGIN_NOT_FOUND", `Orca plugin '${pluginId}' is not installed`)
    }
    const file = await this.resolveStorageFile(plugin.id, plugin.scope, false)
    if (file === undefined) return Object.create(null) as Record<string, unknown>
    try {
      const raw = await readFile(file, "utf8")
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      throw new OrcaPluginError("ORCA_PLUGIN_INVALID", "plugin storage must contain valid JSON")
    }
      if (!isRecord(parsed)) throw new OrcaPluginError("ORCA_PLUGIN_INVALID", "plugin storage must contain a JSON object")
    const keys = Object.keys(parsed)
    if (keys.length > MAX_STORAGE_KEYS) {
      throw new OrcaPluginError("ORCA_PLUGIN_LIMIT", "plugin storage key limit exceeded")
      }
    const result = Object.create(null) as Record<string, unknown>
    for (const key of keys) {
      const value = parsed[key]
      if (!isSafeStorageKey(key) || !isSafeStorageValue(value)) {
        throw new OrcaPluginError("ORCA_PLUGIN_INVALID", "plugin storage contains an invalid key or value")
      }
      result[key] = value
    }
    return result
    } catch (error) {
      if (isNotFoundError(error)) return Object.create(null) as Record<string, unknown>
      if (error instanceof OrcaPluginError) throw error
      throw new OrcaPluginError("ORCA_PLUGIN_INVALID", "plugin storage could not be read")
    }
  }

  async writeStorage(pluginId: string, data: Record<string, unknown>): Promise<void> {
  if (!isSafePluginId(pluginId) || !isRecord(data)) {
    throw new OrcaPluginError("ORCA_PLUGIN_INVALID", "plugin storage input is invalid")
  }
    const plugin = await this.get(pluginId)
    if (plugin === undefined) {
      throw new OrcaPluginError("ORCA_PLUGIN_NOT_FOUND", `Orca plugin '${pluginId}' is not installed`)
    }
    const keys = Object.keys(data)
    if (keys.length > MAX_STORAGE_KEYS) {
      throw new OrcaPluginError("ORCA_PLUGIN_LIMIT", "plugin storage key limit exceeded")
    }
    for (const key of keys) {
      if (!isSafeStorageKey(key) || !isSafeStorageValue(data[key])) {
        throw new OrcaPluginError("ORCA_PLUGIN_INVALID", "plugin storage contains an invalid key or value")
      }
    }
    const serialized = `${JSON.stringify(data, null, 2)}\n`
    if (Buffer.byteLength(serialized, "utf8") > MAX_STORAGE_BYTES) {
      throw new OrcaPluginError("ORCA_PLUGIN_LIMIT", "plugin storage exceeds 1 MiB limit")
    }
    const file = await this.resolveStorageFile(plugin.id, plugin.scope, true)
    if (file === undefined) throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", "plugin storage directory is unavailable")
    await writeFile(file, serialized, { encoding: "utf8", mode: 0o600 })
  }

  private async resolveStorageFile(pluginId: string, scope: "project" | "user", create: boolean): Promise<string | undefined> {
    const root = this.scopeRoot(scope)
    const storageDir = join(root, "storage")
    if (create) await mkdir(storageDir, { recursive: true, mode: 0o700 })

    let rootReal: string
    let storageReal: string
    try {
      ;[rootReal, storageReal] = await Promise.all([realpath(root), realpath(storageDir)])
    } catch (error) {
      if (isNotFoundError(error) && !create) return undefined
      throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", "plugin storage directory is unavailable")
    }
    const relativeDir = relative(rootReal, storageReal)
    if (relativeDir === ".." || relativeDir.startsWith(`..${sep}`) || isAbsolute(relativeDir)) {
      throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", "plugin storage directory escapes its scope")
    }
    const dirInfo = await lstat(storageDir)
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) {
      throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", "plugin storage directory must be a regular directory")
    }

    const file = join(storageReal, `${pluginId}.json`)
    let fileInfo
    try {
      fileInfo = await lstat(file)
    } catch (error) {
      if (isNotFoundError(error)) return create ? file : undefined
      throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", "plugin storage file could not be inspected")
    }
    if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) {
      throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", "plugin storage must be a regular file")
    }
    if (fileInfo.size > MAX_STORAGE_BYTES) {
      throw new OrcaPluginError("ORCA_PLUGIN_LIMIT", "plugin storage exceeds 1 MiB limit")
    }
    return file
  }

  private scopeRoot(scope: "project" | "user"): string {
    return scope === "project" ? this.projectRoot : this.userRoot
  }

  private async findInScope(pluginId: string, scope?: "project" | "user"): Promise<OrcaInstalledPluginView | undefined> {
    if (scope !== undefined) {
      const items = await this.readScopePlugins(scope)
      return items.find((item) => item.id === pluginId)
    }
    return this.get(pluginId)
  }

  private async readScopePlugins(scope: "project" | "user"): Promise<OrcaInstalledPluginView[]> {
    const state = await this.readScopeState(scope)
    const pluginsDir = join(this.scopeRoot(scope), "plugins")
    const result: OrcaInstalledPluginView[] = []
    for (const meta of Object.values(state.plugins)) {
      if (!isSafePluginId(meta.id)) continue
      const dir = join(pluginsDir, meta.id)
      if (!(await pathExists(dir))) continue
      try {
        const manifest = await readManifestFromDir(dir)
        const compatibility = classifyOrcaPluginCompatibility(manifest)
        const settings = resolveEffectiveSettings(manifest, state.settings[meta.id])
        result.push(
          Object.freeze({
            id: manifest.id,
            scope,
            enabled: meta.enabled,
            dir,
            contentHash: meta.contentHash,
            installedAt: meta.installedAt,
            ...(meta.sourceUrl === undefined ? {} : { sourceUrl: meta.sourceUrl }),
            ...(meta.commit === undefined ? {} : { commit: meta.commit }),
            manifest,
            compatibility,
            settings,
          }),
        )
      } catch {
        // Ignore corrupted plugin directories rather than breaking status listing.
      }
    }
    return result
  }

  private async readScopeState(scope: "project" | "user"): Promise<PersistedScopeState> {
    const file = join(this.scopeRoot(scope), "installed.json")
    let fileInfo
    try {
      fileInfo = await lstat(file)
    } catch (error) {
      if (isNotFoundError(error)) return emptyScopeState()
      throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", "installed plugin state could not be inspected")
    }
    if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) {
      throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", "installed plugin state must be a regular file")
    }
    if (fileInfo.size > MAX_SCOPE_STATE_BYTES) {
      throw new OrcaPluginError("ORCA_PLUGIN_LIMIT", "installed plugin state exceeds 2 MiB limit")
    }

    let bytes: Buffer
    try {
      bytes = await readBoundedRegularFile(file, MAX_SCOPE_STATE_BYTES, "installed plugin state")
    } catch (error) {
      if (error instanceof OrcaPluginError) throw error
      throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", "installed plugin state changed while being read")
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(bytes.toString("utf8")) as unknown
    } catch {
      throw new OrcaPluginError("ORCA_PLUGIN_INVALID", "installed plugin state contains invalid JSON")
    }
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.plugins)) {
      throw new OrcaPluginError("ORCA_PLUGIN_INVALID", "installed plugin state has an unsupported shape")
    }
    const entries = Object.entries(parsed.plugins)
    if (entries.length > MAX_INSTALLED_PLUGINS) {
      throw new OrcaPluginError("ORCA_PLUGIN_LIMIT", "installed plugin limit exceeded")
    }
    const plugins = Object.create(null) as Record<string, PersistedPluginMeta>
    for (const [id, entry] of entries) {
      if (
        !isSafePluginId(id) ||
        !isRecord(entry) ||
        entry.id !== id ||
        typeof entry.enabled !== "boolean" ||
        typeof entry.contentHash !== "string" ||
        !SAFE_HASH_RE.test(entry.contentHash) ||
        typeof entry.installedAt !== "number" ||
        !Number.isFinite(entry.installedAt)
      ) {
        continue
      }
      plugins[id] = {
        id,
        enabled: entry.enabled,
        contentHash: entry.contentHash,
        installedAt: entry.installedAt,
        ...(typeof entry.sourceUrl === "string" && entry.sourceUrl.length <= 2_048 ? { sourceUrl: entry.sourceUrl } : {}),
        ...(typeof entry.commit === "string" && SAFE_COMMIT_RE.test(entry.commit) ? { commit: entry.commit } : {}),
      }
    }

    const settings = Object.create(null) as Record<string, Record<string, boolean | string | number>>
    if (isRecord(parsed.settings)) {
      for (const [id, entry] of Object.entries(parsed.settings).slice(0, MAX_INSTALLED_PLUGINS)) {
        if (!isSafePluginId(id) || !isRecord(entry)) continue
        const clean = Object.create(null) as Record<string, boolean | string | number>
        for (const [key, value] of Object.entries(entry).slice(0, MAX_STORAGE_KEYS)) {
          if (SAFE_SETTING_KEY_RE.test(key) && value !== null && isSafeStorageValue(value)) {
            clean[key] = value
          }
        }
        settings[id] = clean
      }
    }
    return { version: 1, plugins, settings }
  }

  private async writeScopeState(scope: "project" | "user", state: PersistedScopeState): Promise<void> {
    const root = this.scopeRoot(scope)
    await mkdir(root, { recursive: true, mode: 0o700 })
    const rootInfo = await lstat(root)
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
      throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", "installed plugin state directory must be a regular directory")
    }
    const file = join(root, "installed.json")
    try {
      const info = await lstat(file)
      if (!info.isFile() || info.isSymbolicLink()) {
        throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", "installed plugin state must be a regular file")
      }
    } catch (error) {
      if (!isNotFoundError(error)) throw error
    }
    const serialized = `${JSON.stringify(state, null, 2)}\n`
    if (Buffer.byteLength(serialized, "utf8") > MAX_SCOPE_STATE_BYTES) {
      throw new OrcaPluginError("ORCA_PLUGIN_LIMIT", "installed plugin state exceeds 2 MiB limit")
    }
    const temporary = join(root, `.installed-${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" })
      // Rename replaces the directory entry atomically and never follows a symlink at the target.
      await rename(temporary, file)
    } finally {
      await rm(temporary, { force: true })
    }
  }

  private async clonePinnedGit(url: string, targetDir: string, ref?: string, commit?: string): Promise<void> {
    const cloneArgs = ["clone", "--no-tags", ...(commit === undefined ? ["--depth", "1"] : []), ...(ref !== undefined && commit === undefined ? ["--branch", ref] : []), "--", url, targetDir]
    await this.runGit(cloneArgs)
    if (commit !== undefined) {
      await this.runGit(["checkout", "--detach", commit], targetDir)
    }
  }

  private async readGitHead(dir: string): Promise<string | undefined> {
    try {
      const out = await this.runGit(["rev-parse", "HEAD"], dir)
      const trimmed = out.trim()
      return SAFE_COMMIT_RE.test(trimmed) ? trimmed : undefined
    } catch {
      return undefined
    }
  }

  private async runGit(args: readonly string[], cwd?: string): Promise<string> {
    const proc = Bun.spawn([this.gitCommand, ...args], {
      ...(cwd === undefined ? {} : { cwd }),
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdout: "pipe",
      stderr: "pipe",
    })
    const timer = setTimeout(() => {
      try {
        proc.kill()
      } catch {
        // Ignore already-exited process.
      }
    }, GIT_TIMEOUT_MS)
    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      if (exitCode !== 0) {
        throw new OrcaPluginError("ORCA_INSTALL_FAILED", stderr.trim().slice(0, 300) || `git exited with code ${String(exitCode)}`)
      }
      return stdout
    } finally {
      clearTimeout(timer)
    }
  }
}

async function readManifestFromDir(dir: string): Promise<OrcaPluginManifest> {
  const manifestPath = join(dir, ORCA_PLUGIN_MANIFEST_FILE)
  let raw: string
  try {
    raw = await readFile(manifestPath, "utf8")
  } catch {
    throw new OrcaPluginError("ORCA_MANIFEST_INVALID", `${ORCA_PLUGIN_MANIFEST_FILE} was not found in plugin directory`)
  }
  return parseOrcaPluginManifestJson(raw)
}

function resolveEffectiveSettings(
  manifest: OrcaPluginManifest,
  overrides: Readonly<Record<string, boolean | string | number>> | undefined,
): Readonly<Record<string, boolean | string | number>> {
  const result: Record<string, boolean | string | number> = {}
  for (const item of manifest.contributes.settings) {
    if (overrides !== undefined && Object.hasOwn(overrides, item.key)) {
      result[item.key] = overrides[item.key]!
    } else if (item.default !== undefined) {
      result[item.key] = item.default
    }
  }
  return Object.freeze(result)
}

function normalizeHash(value: string): string {
  if (!SAFE_HASH_RE.test(value)) {
    throw new OrcaPluginError("ORCA_PLUGIN_INTEGRITY_MISMATCH", "expectedContentHash is invalid")
  }
  return value.startsWith("sha256:") ? value.slice(7).toLowerCase() : value.toLowerCase()
}

function mediaTypeForPath(path: string): string {
  switch (extname(path).toLowerCase()) {
    case ".json":
      return "application/json; charset=utf-8"
    case ".html":
    case ".htm":
      return "text/html; charset=utf-8"
    case ".css":
      return "text/css; charset=utf-8"
    case ".js":
    case ".mjs":
      return "application/javascript; charset=utf-8"
    case ".svg":
      return "image/svg+xml"
    default:
      return "text/plain; charset=utf-8"
  }
}

function wrapScriptPanelHtml(title: string, js: string): string {
  const safeTitle = title.replace(/[<>&"]/g, (ch) => (ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === "&" ? "&amp;" : "&quot;"))
  const safeJs = js.replace(/<\/script/gi, "<\\/script")
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle}</title>
  <style>
    html, body, #root { margin: 0; padding: 0; height: 100%; background: var(--orca-background, #111); color: var(--orca-foreground, #eee); font-family: var(--orca-font-sans, system-ui, sans-serif); }
  </style>
</head>
<body>
  <div id="root"></div>
  <script type="module">
${safeJs}
  </script>
</body>
</html>`
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

function isSafePluginId(value: unknown): value is string {
  return typeof value === "string" && SAFE_PLUGIN_ID_RE.test(value) && !RESERVED_PLUGIN_IDS.has(value)
}

function isNotFoundError(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT"
}

async function readBoundedRegularFile(path: string, maxBytes: number, label: string): Promise<Buffer> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    const before = await lstat(path)
    if (!before.isFile() || before.isSymbolicLink()) {
      throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", `${label} must be a regular file`)
    }
    if (before.size > maxBytes) {
      throw new OrcaPluginError("ORCA_PLUGIN_LIMIT", `${label} exceeds its size limit`)
    }
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const opened = await handle.stat()
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", `${label} changed while being opened`)
    }
    if (opened.size > maxBytes) {
      throw new OrcaPluginError("ORCA_PLUGIN_LIMIT", `${label} exceeds its size limit`)
    }
    const bytes = await handle.readFile()
    if (bytes.byteLength > maxBytes) {
      throw new OrcaPluginError("ORCA_PLUGIN_LIMIT", `${label} exceeds its size limit`)
    }
    const after = await lstat(path)
    if (!after.isFile() || after.isSymbolicLink() || after.dev !== opened.dev || after.ino !== opened.ino) {
      throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", `${label} changed while being read`)
    }
    return bytes
  } catch (error) {
    if (error instanceof OrcaPluginError) throw error
    throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", `${label} could not be read safely`)
  } finally {
    await handle?.close()
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function emptyScopeState(): PersistedScopeState {
  return {
    version: 1,
    plugins: Object.create(null) as Record<string, PersistedPluginMeta>,
    settings: Object.create(null) as Record<string, Record<string, boolean | string | number>>,
  }
}

function isSafeStorageKey(value: string): boolean {
  return value.length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/.test(value)
}

function isSafeStorageValue(value: unknown): value is boolean | string | number | null {
  return (
    value === null ||
    typeof value === "boolean" ||
    (typeof value === "string" && value.length <= 4_096) ||
    (typeof value === "number" && Number.isFinite(value))
  )
}
