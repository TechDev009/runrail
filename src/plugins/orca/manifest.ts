import { OrcaPluginError } from "./errors.ts"

export const ORCA_PLUGIN_MANIFEST_VERSION = 2 as const
export const ORCA_PLUGIN_MANIFEST_FILE = "orca-plugin.json" as const

export const ORCA_EXECUTION_PROFILES = ["data", "declarative", "sandboxed-ui", "trusted-worker"] as const
export type OrcaExecutionProfile = (typeof ORCA_EXECUTION_PROFILES)[number]

export type OrcaCompatibilityLevel = "supported" | "partial" | "unsupported"

export interface OrcaThemeContribution {
  readonly id: string
  readonly label: string
  readonly path: string
  readonly appearance?: "dark" | "light"
}

export interface OrcaSyntaxContribution {
  readonly id: string
  readonly scopeName: string
  readonly path: string
  readonly extensions: readonly string[]
  readonly filenames: readonly string[]
}

export interface OrcaMcpServerContribution {
  readonly name: string
  readonly transport: "http" | "stdio"
  readonly url?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly description?: string
}

export interface OrcaAgentHarnessContribution {
  readonly id: string
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly description?: string
}

export interface OrcaPanelContribution {
  readonly id: string
  readonly title: string
  readonly entry: string
  readonly ui: "html" | "components"
  readonly icon?: string
}

export interface OrcaSettingContribution {
  readonly key: string
  readonly title: string
  readonly type: "boolean" | "string" | "number"
  readonly description?: string
  readonly default?: boolean | string | number
  readonly enum?: readonly (string | number)[]
}

export interface OrcaPluginContributions {
  readonly themes: readonly OrcaThemeContribution[]
  readonly syntaxes: readonly OrcaSyntaxContribution[]
  readonly mcpServers: readonly OrcaMcpServerContribution[]
  readonly agentHarnesses: readonly OrcaAgentHarnessContribution[]
  readonly panels: readonly OrcaPanelContribution[]
  readonly settings: readonly OrcaSettingContribution[]
  readonly hasCommands: boolean
  readonly hasKeybindings: boolean
  readonly hasEvents: boolean
  readonly hasHooks: boolean
  readonly hasReplaces: boolean
}

export interface OrcaPluginManifest {
  readonly manifestVersion: typeof ORCA_PLUGIN_MANIFEST_VERSION
  readonly id: string
  readonly name: string
  readonly version: string
  readonly execution: OrcaExecutionProfile
  readonly description?: string
  readonly license?: string
  readonly repository?: string
  readonly homepage?: string
  readonly icon?: string
  readonly main?: string
  readonly engines?: { readonly orca?: string }
  readonly capabilities: readonly string[]
  readonly contributes: OrcaPluginContributions
}

export interface OrcaCompatibilityReport {
  readonly level: OrcaCompatibilityLevel
  readonly reasons: readonly string[]
  readonly supportedPanels: readonly OrcaPanelContribution[]
  readonly unsupportedPanels: readonly OrcaPanelContribution[]
}

const MAX_MANIFEST_BYTES = 256 * 1024
const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{0,63}$/
const RESERVED_IDS = new Set(["constructor", "prototype", "__proto__"])
const WINDOWS_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/
const CAPABILITY_RE = /^[a-z][a-z0-9_-]{0,31}:[a-z][a-z0-9_-]{0,31}$/
const SAFE_NAME_RE = /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/
const SAFE_COMMAND_RE = /^[a-zA-Z0-9._/@+-]{1,256}$/

/** Validate a relative asset path inside an Orca plugin directory. */
export function validateOrcaRelativePath(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256 || /[\0\r\n]/.test(value)) {
    throw new OrcaPluginError("ORCA_MANIFEST_INVALID", `${field} must be a non-empty relative path`)
  }
  if (value.startsWith("/") || value.includes("\\") || /^[A-Za-z]:/.test(value)) {
    throw new OrcaPluginError("ORCA_MANIFEST_INVALID", `${field} must be a relative POSIX path`)
  }
  const segments = value.split("/")
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === ".." || WINDOWS_DEVICE_RE.test(segment)) {
      throw new OrcaPluginError("ORCA_MANIFEST_INVALID", `${field} contains an unsafe path segment`)
    }
  }
  return value
}

export function parseOrcaPluginManifestJson(text: string): OrcaPluginManifest {
  if (typeof text !== "string" || text.length === 0 || Buffer.byteLength(text, "utf8") > MAX_MANIFEST_BYTES) {
    throw new OrcaPluginError("ORCA_MANIFEST_INVALID", "manifest JSON is empty or exceeds size limit")
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw new OrcaPluginError("ORCA_MANIFEST_INVALID", "manifest JSON could not be parsed")
  }
  return parseOrcaPluginManifest(parsed)
}

export function parseOrcaPluginManifest(value: unknown): OrcaPluginManifest {
  if (!isRecord(value)) throw new OrcaPluginError("ORCA_MANIFEST_INVALID", "manifest must be an object")
  if (value.manifestVersion !== ORCA_PLUGIN_MANIFEST_VERSION) {
    throw new OrcaPluginError("ORCA_MANIFEST_INVALID", "only manifestVersion 2 is supported")
  }
  const id = requireString(value.id, "id", 64)
  if (!PLUGIN_ID_RE.test(id) || RESERVED_IDS.has(id)) {
    throw new OrcaPluginError("ORCA_MANIFEST_INVALID", "id must be kebab-case and not reserved")
  }
  const name = requireString(value.name, "name", 128)
  const version = requireString(value.version, "version", 64)
  if (!VERSION_RE.test(version)) {
    throw new OrcaPluginError("ORCA_MANIFEST_INVALID", "version is invalid")
  }
  const execution = parseExecutionProfile(value.execution)
  const description = optionalDisplayText(value.description, 1_024)
  const license = optionalDisplayText(value.license, 64)
  const repository = optionalHttpsUrl(value.repository)
  const homepage = optionalHttpsUrl(value.homepage)
  const icon = value.icon === undefined ? undefined : validateOrcaRelativePath(value.icon, "icon")
  const main = value.main === undefined ? undefined : validateOrcaRelativePath(value.main, "main")
  const engines = isRecord(value.engines) && typeof value.engines.orca === "string" && value.engines.orca.length <= 64
    ? Object.freeze({ orca: value.engines.orca })
    : undefined
  const capabilities = parseCapabilities(value.capabilities)
  const contributes = parseContributions(value.contributes)

  return Object.freeze({
    manifestVersion: ORCA_PLUGIN_MANIFEST_VERSION,
    id,
    name,
    version,
    execution,
    ...(description === undefined ? {} : { description }),
    ...(license === undefined ? {} : { license }),
    ...(repository === undefined ? {} : { repository }),
    ...(homepage === undefined ? {} : { homepage }),
    ...(icon === undefined ? {} : { icon }),
    ...(main === undefined ? {} : { main }),
    ...(engines === undefined ? {} : { engines }),
    capabilities,
    contributes,
  })
}

export function classifyOrcaPluginCompatibility(manifest: OrcaPluginManifest): OrcaCompatibilityReport {
  const reasons: string[] = []
  const supportedPanels = manifest.contributes.panels.filter((panel) => panel.ui === "html")
  const unsupportedPanels = manifest.contributes.panels.filter((panel) => panel.ui !== "html")

  if (manifest.execution === "trusted-worker" || manifest.main !== undefined) {
    reasons.push("Requires Orca trusted-worker Node runtime (Tier 3, not supported in Runrail)")
  }
  if (manifest.contributes.hasHooks) {
    reasons.push("Uses Orca agent lifecycle hooks (requires trusted-worker)")
  }
  if (manifest.contributes.hasEvents) {
    reasons.push("Subscribes to Orca internal worker events (requires trusted-worker)")
  }
  if (manifest.contributes.hasReplaces) {
    reasons.push("Overrides built-in Orca actions via command replaces")
  }
  if (unsupportedPanels.length > 0) {
    reasons.push(`${String(unsupportedPanels.length)} panel(s) use Orca's headless components renderer instead of HTML`)
  }

  const hasSupportedSurface =
    manifest.contributes.themes.length > 0 ||
    manifest.contributes.syntaxes.length > 0 ||
    manifest.contributes.mcpServers.length > 0 ||
    manifest.contributes.agentHarnesses.length > 0 ||
    supportedPanels.length > 0

  let level: OrcaCompatibilityLevel
  if (manifest.execution === "trusted-worker" || manifest.main !== undefined) {
    level = "unsupported"
  } else if (reasons.length === 0) {
    level = "supported"
  } else if (hasSupportedSurface) {
    level = "partial"
  } else {
    level = "unsupported"
  }

  return Object.freeze({
    level,
    reasons: Object.freeze(reasons),
    supportedPanels: Object.freeze(supportedPanels),
    unsupportedPanels: Object.freeze(unsupportedPanels),
  })
}

function parseExecutionProfile(value: unknown): OrcaExecutionProfile {
  if (typeof value === "string" && (ORCA_EXECUTION_PROFILES as readonly string[]).includes(value)) {
    return value as OrcaExecutionProfile
  }
  throw new OrcaPluginError("ORCA_MANIFEST_INVALID", "execution profile must be data, declarative, sandboxed-ui, or trusted-worker")
}

function parseCapabilities(value: unknown): readonly string[] {
  if (value === undefined) return Object.freeze([])
  if (!Array.isArray(value) || value.length > 64) {
    throw new OrcaPluginError("ORCA_MANIFEST_INVALID", "capabilities must be an array of at most 64 items")
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    const kind = typeof item === "string" ? item : isRecord(item) && typeof item.kind === "string" ? item.kind : undefined
    if (kind === undefined || !CAPABILITY_RE.test(kind)) {
      throw new OrcaPluginError("ORCA_MANIFEST_INVALID", "capability entry is invalid")
    }
    if (!seen.has(kind)) {
      seen.add(kind)
      result.push(kind)
    }
  }
  return Object.freeze(result.sort())
}

function parseContributions(value: unknown): OrcaPluginContributions {
  if (value === undefined) {
    return Object.freeze({
      themes: Object.freeze([]),
      syntaxes: Object.freeze([]),
      mcpServers: Object.freeze([]),
      agentHarnesses: Object.freeze([]),
      panels: Object.freeze([]),
      settings: Object.freeze([]),
      hasCommands: false,
      hasKeybindings: false,
      hasEvents: false,
      hasHooks: false,
      hasReplaces: false,
    })
  }
  if (!isRecord(value)) throw new OrcaPluginError("ORCA_MANIFEST_INVALID", "contributes must be an object")

  const themes = parseThemes(value.themes)
  const syntaxes = parseSyntaxes(value.syntaxes)
  const mcpServers = parseMcpServers(value.mcpServers)
  const agentHarnesses = parseAgentHarnesses(value.agentHarnesses ?? value.agents)
  const panels = parsePanels(value.panels)
  const settings = parseSettings(value.settings)
  const commands = Array.isArray(value.commands) ? value.commands : []
  const hasCommands = commands.length > 0
  const hasReplaces = commands.some((item) => isRecord(item) && typeof item.replaces === "string" && item.replaces.length > 0)
  const hasKeybindings = Array.isArray(value.keybindings) && value.keybindings.length > 0
  const hasEvents = Array.isArray(value.events) && value.events.length > 0
  const hasHooks = Array.isArray(value.hooks) && value.hooks.length > 0

  return Object.freeze({
    themes,
    syntaxes,
    mcpServers,
    agentHarnesses,
    panels,
    settings,
    hasCommands,
    hasKeybindings,
    hasEvents,
    hasHooks,
    hasReplaces,
  })
}

function parseThemes(value: unknown): readonly OrcaThemeContribution[] {
  if (value === undefined) return Object.freeze([])
  if (!Array.isArray(value) || value.length > 32) throw new OrcaPluginError("ORCA_MANIFEST_INVALID", "contributes.themes is invalid")
  return Object.freeze(
    value.map((item, index) => {
      if (!isRecord(item)) throw new OrcaPluginError("ORCA_MANIFEST_INVALID", `theme[${String(index)}] is invalid`)
      const id = requireSafeName(item.id ?? `theme-${String(index + 1)}`, `themes[${String(index)}].id`)
      const label = requireString(item.label ?? item.name ?? id, `themes[${String(index)}].label`, 128)
      const path = validateOrcaRelativePath(item.path, `themes[${String(index)}].path`)
      const appearance = item.appearance === "dark" || item.appearance === "light"
        ? item.appearance
        : item.uiTheme === "vs"
          ? "light"
          : item.uiTheme === "vs-dark"
            ? "dark"
            : undefined
      return Object.freeze({ id, label, path, ...(appearance === undefined ? {} : { appearance }) })
    }),
  )
}

function parseSyntaxes(value: unknown): readonly OrcaSyntaxContribution[] {
  if (value === undefined) return Object.freeze([])
  if (!Array.isArray(value) || value.length > 32) throw new OrcaPluginError("ORCA_MANIFEST_INVALID", "contributes.syntaxes is invalid")
  return Object.freeze(
    value.map((item, index) => {
      if (!isRecord(item)) throw new OrcaPluginError("ORCA_MANIFEST_INVALID", `syntaxes[${String(index)}] is invalid`)
      const id = requireSafeName(item.id, `syntaxes[${String(index)}].id`)
      const scopeName = requireString(item.scopeName ?? `source.${id}`, `syntaxes[${String(index)}].scopeName`, 128)
      const path = validateOrcaRelativePath(item.path ?? item.grammar, `syntaxes[${String(index)}].path`)
      const extensions = parseStringArray(item.extensions ?? item.fileExtensions, 32, 32).map((ext) => (ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`))
      const filenames = parseStringArray(item.filenames ?? item.fileNames, 32, 64)
      return Object.freeze({ id, scopeName, path, extensions: Object.freeze(extensions), filenames: Object.freeze(filenames) })
    }),
  )
}

function parseMcpServers(value: unknown): readonly OrcaMcpServerContribution[] {
  if (value === undefined) return Object.freeze([])
  if (!Array.isArray(value) || value.length > 16) throw new OrcaPluginError("ORCA_MANIFEST_INVALID", "contributes.mcpServers is invalid")
  return Object.freeze(
    value.map((item, index) => {
      if (!isRecord(item)) throw new OrcaPluginError("ORCA_MANIFEST_INVALID", `mcpServers[${String(index)}] is invalid`)
      // Orca forbids embedded credentials/headers in public plugin manifests.
      if (item.headers !== undefined || item.token !== undefined || item.apiKey !== undefined || item.secret !== undefined) {
        throw new OrcaPluginError("ORCA_MANIFEST_INVALID", "MCP server contributions must not embed headers or secrets")
      }
      const name = requireSafeName(item.name, `mcpServers[${String(index)}].name`)
      const description = optionalDisplayText(item.description, 512)
      if (typeof item.url === "string") {
        const url = requireHttpsUrl(item.url, `mcpServers[${String(index)}].url`)
        return Object.freeze({ name, transport: "http" as const, url, ...(description === undefined ? {} : { description }) })
      }
      if (typeof item.command === "string") {
        const command = item.command.trim()
        if (!SAFE_COMMAND_RE.test(command)) {
          throw new OrcaPluginError("ORCA_MANIFEST_INVALID", `mcpServers[${String(index)}].command is invalid`)
        }
        const args = parseStringArray(item.args, 32, 512)
        return Object.freeze({ name, transport: "stdio" as const, command, args: Object.freeze(args), ...(description === undefined ? {} : { description }) })
      }
      throw new OrcaPluginError("ORCA_MANIFEST_INVALID", `mcpServers[${String(index)}] must specify url or command`)
    }),
  )
}

function parseAgentHarnesses(value: unknown): readonly OrcaAgentHarnessContribution[] {
  if (value === undefined) return Object.freeze([])
  if (!Array.isArray(value) || value.length > 16) throw new OrcaPluginError("ORCA_MANIFEST_INVALID", "contributes.agentHarnesses is invalid")
  return Object.freeze(
    value.map((item, index) => {
      if (!isRecord(item)) throw new OrcaPluginError("ORCA_MANIFEST_INVALID", `agentHarnesses[${String(index)}] is invalid`)
      const id = requireSafeName(item.id, `agentHarnesses[${String(index)}].id`)
      const name = requireString(item.name ?? id, `agentHarnesses[${String(index)}].name`, 128)
      const command = requireString(item.command, `agentHarnesses[${String(index)}].command`, 256)
      if (!SAFE_COMMAND_RE.test(command)) {
        throw new OrcaPluginError("ORCA_MANIFEST_INVALID", `agentHarnesses[${String(index)}].command is invalid`)
      }
      const args = parseStringArray(item.args, 32, 512)
      const description = optionalDisplayText(item.description, 512)
      return Object.freeze({ id, name, command, args: Object.freeze(args), ...(description === undefined ? {} : { description }) })
    }),
  )
}

function parsePanels(value: unknown): readonly OrcaPanelContribution[] {
  if (value === undefined) return Object.freeze([])
  if (!Array.isArray(value) || value.length > 16) throw new OrcaPluginError("ORCA_MANIFEST_INVALID", "contributes.panels is invalid")
  return Object.freeze(
    value.map((item, index) => {
      if (!isRecord(item)) throw new OrcaPluginError("ORCA_MANIFEST_INVALID", `panels[${String(index)}] is invalid`)
      const id = requireSafeName(item.id, `panels[${String(index)}].id`)
      const title = requireString(item.title ?? id, `panels[${String(index)}].title`, 128)
      const entry = validateOrcaRelativePath(item.entry, `panels[${String(index)}].entry`)
      const ui = item.ui === "components" ? "components" : "html"
      const icon = typeof item.icon === "string" && item.icon.length > 0 && item.icon.length <= 64 ? item.icon : undefined
      return Object.freeze({ id, title, entry, ui, ...(icon === undefined ? {} : { icon }) })
    }),
  )
}

function parseSettings(value: unknown): readonly OrcaSettingContribution[] {
  if (value === undefined) return Object.freeze([])
  if (!Array.isArray(value) || value.length > 64) throw new OrcaPluginError("ORCA_MANIFEST_INVALID", "contributes.settings is invalid")
  return Object.freeze(
    value.map((item, index) => {
      if (!isRecord(item)) throw new OrcaPluginError("ORCA_MANIFEST_INVALID", `settings[${String(index)}] is invalid`)
      const key = requireSafeName(item.key, `settings[${String(index)}].key`)
      const title = requireString(item.title ?? key, `settings[${String(index)}].title`, 128)
      const type = item.type === "boolean" || item.type === "string" || item.type === "number" ? item.type : undefined
      if (type === undefined) throw new OrcaPluginError("ORCA_MANIFEST_INVALID", `settings[${String(index)}].type is invalid`)
      const description = optionalDisplayText(item.description, 512)
      const defaultValue = typeof item.default === type ? (item.default as boolean | string | number) : undefined
      const enumValues = Array.isArray(item.enum)
        ? Object.freeze(item.enum.slice(0, 32).filter((entry): entry is string | number => typeof entry === "string" || typeof entry === "number"))
        : undefined
      return Object.freeze({
        key,
        title,
        type,
        ...(description === undefined ? {} : { description }),
        ...(defaultValue === undefined ? {} : { default: defaultValue }),
        ...(enumValues === undefined || enumValues.length === 0 ? {} : { enum: enumValues }),
      })
    }),
  )
}

function parseStringArray(value: unknown, maxItems: number, maxLen: number): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new OrcaPluginError("ORCA_MANIFEST_INVALID", "string list exceeds bounds")
  }
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || item.length > maxLen || /[\0\r\n]/.test(item)) {
      throw new OrcaPluginError("ORCA_MANIFEST_INVALID", "string list item is invalid")
    }
    result.push(item)
  }
  return result
}

function requireString(value: unknown, field: string, maxLen: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLen || /[\0\r\n]/.test(value)) {
    throw new OrcaPluginError("ORCA_MANIFEST_INVALID", `${field} is invalid`)
  }
  return value.trim()
}

function requireSafeName(value: unknown, field: string): string {
  const text = requireString(value, field, 64)
  if (!SAFE_NAME_RE.test(text)) {
    throw new OrcaPluginError("ORCA_MANIFEST_INVALID", `${field} is invalid`)
  }
  return text
}

function optionalDisplayText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen)
  return text.length === 0 ? undefined : text
}

function requireHttpsUrl(value: unknown, field: string): string {
  const url = optionalHttpsUrl(value)
  if (url === undefined) throw new OrcaPluginError("ORCA_MANIFEST_INVALID", `${field} must be an https URL`)
  return url
}

function optionalHttpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 2_048 || /[\0\r\n]/.test(value)) return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== "https:" || url.username.length > 0 || url.password.length > 0) return undefined
    return url.toString()
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
