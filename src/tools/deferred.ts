import type { NativeTool } from "@nifrajs/coding-agent"

/**
 * Progressive / deferred tool disclosure.
 *
 * Keeps core editing and search tools declared with full JSON schemas on every turn while
 * collapsing secondary, background, verification, browser, and connector/MCP tools behind a
 * single compact `load_tools` meta-tool. Once a session loads a deferred tool, it remains in
 * that session's active list (sorted deterministically by name) so the KV-cache prefix stays
 * stable across subsequent turns.
 */

export const LOAD_TOOLS_NAME = "load_tools"

export const DEFAULT_CORE_TOOL_NAMES: readonly string[] = Object.freeze([
  "read_file",
  "edit_file",
  "write_file",
  "list_files",
  "find_files",
  "search_files",
  "run_command",
  "code_mode",
])

const MAX_MANIFEST_CHARS = 1_600
const MAX_SUMMARY_CHARS = 72
const MAX_LOAD_PER_CALL = 16
const MAX_LOADED_PER_SESSION = 64
const MAX_SESSIONS = 64

export interface DeferredToolCatalogOptions {
  /** Override the always-loaded core tool names. Defaults to `DEFAULT_CORE_TOOL_NAMES`. */
  readonly core?: readonly string[]
  /** Minimum number of deferred tools required to enable lazy loading. Defaults to `1`. */
  readonly minDeferred?: number
  /** Session identifier used to track activated deferred tools when no call-time ID is supplied. */
  readonly sessionId?: string
}

export interface DeferredToolCatalog {
  readonly enabled: boolean
  readonly coreTools: readonly NativeTool[]
  readonly deferredTools: readonly NativeTool[]
  readonly loadTool: NativeTool | undefined
  /** Active tool list for `sessionId` (core + `load_tools` + activated deferred tools, sorted by name). */
  activeTools(sessionId?: string): readonly NativeTool[]
  /** All underlying tools (both core and deferred) for host execution lookup. */
  readonly allTools: readonly NativeTool[]
  /** Names of deferred tools activated for `sessionId`. */
  loadedNames(sessionId?: string): readonly string[]
  /** Build a bounded manifest summarizing deferred tools. */
  manifest(): string
  /** Activate one or more deferred tools for `sessionId`; returns `{ loaded, unknown }`. */
  activate(names: readonly string[], sessionId?: string): { readonly loaded: readonly string[]; readonly unknown: readonly string[] }
  /** Clear session activation state (e.g. when a session closes). */
  reset(sessionId?: string): void
}

function compareByName(left: { readonly name: string }, right: { readonly name: string }): number {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0
}

function clipSummary(description: string): string {
  const flat = description.replace(/\s+/g, " ").trim()
  if (flat.length === 0) return ""
  const sentence = flat.split(/(?<=\.)\s+/)[0] ?? flat
  return sentence.length <= MAX_SUMMARY_CHARS ? sentence : `${sentence.slice(0, MAX_SUMMARY_CHARS - 3).trimEnd()}...`
}

function formatManifest(deferred: readonly NativeTool[]): string {
  const lines: string[] = []
  let used = 0
  for (let i = 0; i < deferred.length; i += 1) {
    const tool = deferred[i]!
    const summary = clipSummary(tool.description)
    const entry = summary.length > 0 ? `- ${tool.name}: ${summary}` : `- ${tool.name}`
    const added = entry.length + (lines.length > 0 ? 1 : 0)
    if (used + added > MAX_MANIFEST_CHARS) {
      lines.push(`- (+${deferred.length - i} more deferred tools)`)
      break
    }
    lines.push(entry)
    used += added
  }
  return lines.join("\n")
}

export function createDeferredToolCatalog(
  tools: readonly NativeTool[],
  options: DeferredToolCatalogOptions = {},
): DeferredToolCatalog {
  const coreSet = new Set(options.core ?? DEFAULT_CORE_TOOL_NAMES)
  const minDeferred = Math.max(1, Math.floor(options.minDeferred ?? 1))
  const defaultSession = options.sessionId ?? "default"

  const sortedAll = [...tools].sort(compareByName)
  const coreTools: NativeTool[] = []
  const deferredTools: NativeTool[] = []
  const deferredByName = new Map<string, NativeTool>()

  for (const tool of sortedAll) {
    if (tool.name === LOAD_TOOLS_NAME) continue
    if (coreSet.has(tool.name)) {
      coreTools.push(tool)
    } else {
      deferredTools.push(tool)
      deferredByName.set(tool.name, tool)
    }
  }

  const enabled = deferredTools.length >= minDeferred
  const manifestText = enabled ? formatManifest(deferredTools) : ""
  const sessionLoaded = new Map<string, Set<string>>()

  const getOrCreateSession = (sessionId: string): Set<string> => {
    let set = sessionLoaded.get(sessionId)
    if (set === undefined) {
      if (sessionLoaded.size >= MAX_SESSIONS) {
        const oldest = sessionLoaded.keys().next()
        if (oldest.done !== true) sessionLoaded.delete(oldest.value)
      }
      set = new Set<string>()
      sessionLoaded.set(sessionId, set)
    }
    return set
  }

  const activate = (
    names: readonly string[],
    sessionId = defaultSession,
  ): { readonly loaded: readonly string[]; readonly unknown: readonly string[] } => {
    const loaded: string[] = []
    const unknown: string[] = []
    const seen = new Set<string>()
    const active = getOrCreateSession(sessionId)
    for (const raw of names.slice(0, MAX_LOAD_PER_CALL)) {
      if (typeof raw !== "string") continue
      const name = raw.trim()
      if (name.length === 0 || name.length > 128 || seen.has(name)) continue
      seen.add(name)
      if (!deferredByName.has(name)) {
        unknown.push(name)
        continue
      }
      if (!active.has(name) && active.size < MAX_LOADED_PER_SESSION) {
        active.add(name)
      }
      if (active.has(name)) loaded.push(name)
    }
    return Object.freeze({ loaded: Object.freeze(loaded), unknown: Object.freeze(unknown) })
  }

  const loadTool: NativeTool | undefined = enabled
    ? Object.freeze({
        name: LOAD_TOOLS_NAME,
        description: `Load full schemas for deferred tools before calling them. Deferred tools:\n${manifestText}`,
        async execute(input: unknown): Promise<string> {
          if (input === null || typeof input !== "object" || Array.isArray(input)) {
            return JSON.stringify({ error: "load_tools expects { names: string[] }" })
          }
          const rawNames = (input as Record<string, unknown>).names
          if (!Array.isArray(rawNames) || rawNames.length === 0) {
            return JSON.stringify({ error: "names must be a non-empty array of deferred tool names" })
          }
          const result = activate(
            rawNames.filter((item): item is string => typeof item === "string"),
            defaultSession,
          )
          return JSON.stringify({
            loaded: result.loaded,
            ...(result.unknown.length > 0 ? { unknown: result.unknown } : {}),
            note: result.loaded.length > 0
              ? "Requested tool schemas are active for subsequent turns."
              : "No matching deferred tools were loaded.",
          })
        },
      })
    : undefined

  const activeTools = (sessionId = defaultSession): readonly NativeTool[] => {
    if (!enabled || loadTool === undefined) return Object.freeze([...sortedAll])
    const loaded = sessionLoaded.get(sessionId)
    const activated: NativeTool[] = []
    if (loaded !== undefined && loaded.size > 0) {
      for (const tool of deferredTools) {
        if (loaded.has(tool.name)) activated.push(tool)
      }
    }
    return Object.freeze([...coreTools, loadTool, ...activated].sort(compareByName))
  }

  const loadedNames = (sessionId = defaultSession): readonly string[] => {
    const loaded = sessionLoaded.get(sessionId)
    if (loaded === undefined || loaded.size === 0) return Object.freeze([])
    return Object.freeze([...loaded].sort())
  }

  const reset = (sessionId?: string): void => {
    if (sessionId === undefined) sessionLoaded.clear()
    else sessionLoaded.delete(sessionId)
  }

  return Object.freeze({
    enabled,
    coreTools: Object.freeze([...coreTools]),
    deferredTools: Object.freeze([...deferredTools]),
    loadTool,
    activeTools,
    allTools: Object.freeze([...sortedAll]),
    loadedNames,
    manifest: () => manifestText,
    activate,
    reset,
  })
}
