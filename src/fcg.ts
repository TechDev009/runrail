import type { BehaviorMcpServer } from "./behavior/config.ts"
import { resolveFcgBinary } from "./lsp/fcg-lsp-client.ts"
import { filteredEnvironment } from "./workspace/policy.ts"

/**
 * First-party integration for Fast Code Graph (`fcg`): a zero-copy code-graph, trigram, BM25, AST,
 * LSP bridge, and static-analysis MCP server. Unlike Nifra (which only activates in Nifra projects),
 * `fcg` applies in any workspace when an `fcg` binary is installed unless the user disables it.
 *
 * `fcg: false` (`--no-fcg`, `RUNRAIL_FCG=off`) turns off both the `fcg` MCP server and the default
 * Code-Mode FCG/LSP handlers.
 */
export interface FcgUse {
  /** Runrail's own loop has the `fcg mcp` tools. */
  readonly mcp: boolean
  /** Default Code-Mode FCG/LSP handlers are enabled for this session. */
  readonly codeMode: boolean
}

export const FCG_OFF_HINT = "--no-fcg or RUNRAIL_FCG=off turns it off"

/** Safe read-only `fcg` MCP tools (4 default + 3 enabled by `--allow-analysis`). */
export const FCG_MCP_READ_ONLY = Object.freeze([
  "fcg_explore",
  "fcg_find",
  "fcg_impact",
  "fcg_slice",
  "fcg_audit",
  "fcg_clones",
  "fcg_query",
])

/** `RUNRAIL_FCG`: `off` or `on` for every session this process opens; anything else leaves it to the default. */
export function fcgSettingFromEnvironment(value = process.env.RUNRAIL_FCG): boolean | undefined {
  const setting = value?.trim().toLowerCase()
  if (setting === "off" || setting === "0" || setting === "false") return false
  if (setting === "on" || setting === "1" || setting === "true") return true
  return undefined
}

/** Whether `fcg` applies here (enabled by default unless explicitly turned off). */
export function fcgApplies(setting: boolean | undefined): boolean {
  return setting ?? fcgSettingFromEnvironment() ?? true
}

/**
 * The `fcg mcp` server when `fcg` is enabled and installed, unless the behavior file names its own
 * `fcg` server. Only a trusted system/installed binary from `resolveFcgBinary` is started.
 */
export function fcgMcpServer(
  root: string,
  setting: boolean | undefined,
  configured: readonly BehaviorMcpServer[],
  env: NodeJS.ProcessEnv = filteredEnvironment(),
): BehaviorMcpServer | undefined {
  if (configured.some((server) => server.name === "fcg") || !fcgApplies(setting)) return undefined
  const command = resolveFcgBinary(env)
  if (command === undefined) return undefined
  return Object.freeze({
    transport: "stdio",
    name: "fcg",
    command,
    args: Object.freeze(["mcp", "--allow-analysis", root]),
    env: Object.freeze([]),
    enabled: true,
    readOnlyTools: FCG_MCP_READ_ONLY,
  })
}

/** One line for a person at a terminal, or undefined when `fcg` is not in use. */
export function fcgNotice(use: FcgUse): string | undefined {
  const parts = [
    ...(use.mcp ? ["Runrail's agent has the `fcg mcp` tools"] : []),
    ...(use.codeMode ? ["Code-Mode FCG/LSP handlers are enabled"] : []),
  ]
  if (parts.length === 0) return undefined
  return `Fast Code Graph (fcg): ${parts.join("; ")}. ${FCG_OFF_HINT}.`
}
