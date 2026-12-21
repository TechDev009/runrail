import type { BehaviorMcpServer } from "../../behavior/config.ts"
import type { OrcaAgentHarnessContribution, OrcaPanelContribution, OrcaPluginManifest, OrcaSyntaxContribution, OrcaThemeContribution } from "./manifest.ts"
import { classifyOrcaPluginCompatibility } from "./manifest.ts"

export interface InstalledOrcaPluginRecord {
  readonly id: string
  readonly scope: "project" | "user"
  readonly enabled: boolean
  readonly dir: string
  readonly contentHash: string
  readonly installedAt: number
  readonly sourceUrl?: string
  readonly commit?: string
  readonly manifest: OrcaPluginManifest
}

export interface OrcaPluginMcpEntry {
  readonly pluginId: string
  readonly server: BehaviorMcpServer
}

export interface OrcaPluginHarnessEntry {
  readonly pluginId: string
  readonly id: string
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly description?: string
  /** Terminal-only CLI launchers have no Runrail approval gate or evidence capture. */
  readonly tier: "terminal-only"
  readonly approvals: false
  readonly evidence: false
}

export interface OrcaPluginThemeEntry {
  readonly pluginId: string
  readonly theme: OrcaThemeContribution
}

export interface OrcaPluginSyntaxEntry {
  readonly pluginId: string
  readonly syntax: OrcaSyntaxContribution
}

export interface OrcaPluginPanelEntry {
  readonly pluginId: string
  readonly pluginName: string
  readonly panel: OrcaPanelContribution
  readonly capabilities: readonly string[]
}

const SAFE_MCP_NAME = /^[a-z][a-z0-9_-]{0,31}$/

/** Extract BehaviorMcpServer entries from enabled Orca plugins, deduplicating server names safely. */
export function orcaMcpServersFromPlugins(plugins: readonly InstalledOrcaPluginRecord[]): readonly OrcaPluginMcpEntry[] {
  const used = new Set<string>()
  const entries: OrcaPluginMcpEntry[] = []

  for (const plugin of plugins) {
    if (!plugin.enabled) continue
    for (const mcp of plugin.manifest.contributes.mcpServers) {
      const base = normalizeMcpName(mcp.name)
      let name = base
      let suffix = 2
      while (used.has(name)) {
        name = `${base.slice(0, 32 - String(suffix).length - 1)}-${String(suffix)}`
        suffix += 1
      }
      used.add(name)
      const server: BehaviorMcpServer = mcp.transport === "http" && mcp.url !== undefined
        ? Object.freeze({ name, transport: "http" as const, url: mcp.url, enabled: true })
        : Object.freeze({
            name,
            transport: "stdio" as const,
            command: mcp.command ?? "",
            args: Object.freeze([...(mcp.args ?? [])]),
            env: Object.freeze([]),
            enabled: true,
          })
      entries.push(Object.freeze({ pluginId: plugin.id, server }))
    }
  }
  return Object.freeze(entries)
}

/** Extract terminal-only CLI agent descriptors from enabled Orca plugins. */
export function orcaHarnessesFromPlugins(plugins: readonly InstalledOrcaPluginRecord[]): readonly OrcaPluginHarnessEntry[] {
  const seen = new Set<string>()
  const entries: OrcaPluginHarnessEntry[] = []

  for (const plugin of plugins) {
    if (!plugin.enabled) continue
    for (const harness of plugin.manifest.contributes.agentHarnesses as readonly OrcaAgentHarnessContribution[]) {
      const id = `${plugin.id}:${harness.id}`
      if (seen.has(id)) continue
      seen.add(id)
      entries.push(
        Object.freeze({
          pluginId: plugin.id,
          id,
          name: harness.name,
          command: harness.command,
          args: Object.freeze([...harness.args]),
          ...(harness.description === undefined ? {} : { description: harness.description }),
          tier: "terminal-only" as const,
          approvals: false as const,
          evidence: false as const,
        }),
      )
    }
  }
  return Object.freeze(entries)
}

/** Extract themes contributed by enabled Orca plugins. */
export function orcaThemesFromPlugins(plugins: readonly InstalledOrcaPluginRecord[]): readonly OrcaPluginThemeEntry[] {
  const entries: OrcaPluginThemeEntry[] = []
  for (const plugin of plugins) {
    if (!plugin.enabled) continue
    for (const theme of plugin.manifest.contributes.themes) {
      entries.push(Object.freeze({ pluginId: plugin.id, theme }))
    }
  }
  return Object.freeze(entries)
}

/** Extract TextMate syntax grammars contributed by enabled Orca plugins. */
export function orcaSyntaxesFromPlugins(plugins: readonly InstalledOrcaPluginRecord[]): readonly OrcaPluginSyntaxEntry[] {
  const entries: OrcaPluginSyntaxEntry[] = []
  for (const plugin of plugins) {
    if (!plugin.enabled) continue
    for (const syntax of plugin.manifest.contributes.syntaxes) {
      entries.push(Object.freeze({ pluginId: plugin.id, syntax }))
    }
  }
  return Object.freeze(entries)
}

/** Extract supported Tier 2 HTML panels contributed by enabled Orca plugins. */
export function orcaPanelsFromPlugins(plugins: readonly InstalledOrcaPluginRecord[]): readonly OrcaPluginPanelEntry[] {
  const entries: OrcaPluginPanelEntry[] = []
  for (const plugin of plugins) {
    if (!plugin.enabled) continue
    const report = classifyOrcaPluginCompatibility(plugin.manifest)
    for (const panel of report.supportedPanels) {
      entries.push(
        Object.freeze({
          pluginId: plugin.id,
          pluginName: plugin.manifest.name,
          panel,
          capabilities: plugin.manifest.capabilities,
        }),
      )
    }
  }
  return Object.freeze(entries)
}

function normalizeMcpName(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z]+/, "").slice(0, 32)
  return SAFE_MCP_NAME.test(cleaned) ? cleaned : "orca-mcp"
}
