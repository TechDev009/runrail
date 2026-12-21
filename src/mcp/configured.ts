import type { NativeTool } from "@nifrajs/coding-agent"
import type { BehaviorMcpServer } from "../behavior/config.ts"
import { grantOf, mcpGrantKey, type IntegrationGrants } from "../connectors/tools.ts"
import { createMcpToolEntries } from "./bridge.ts"
import { McpClient, type McpHttpClientOptions, type McpStdioClientOptions } from "./client.ts"
import type { McpSignIns } from "./oauth.ts"
import type { McpVariables } from "./variables.ts"

/**
 * MCP servers named in the behavior file, started for Runrail's own loop and relayed to other
 * backends under the same per-role grants. A server that does not start or list its tools is
 * reported and left out; it never stops the session from opening.
 */

export type McpServerState = "ready" | "failed" | "off"

export interface McpToolSummary {
  readonly name: string
  readonly readOnlyHint?: boolean
  readonly destructiveHint?: boolean
}

export interface McpServerStatus {
  readonly name: string
  readonly state: McpServerState
  readonly tools: number
  /** Stable code only; a server's own error text can carry paths or tokens. */
  readonly code?: string
  /** Optional discovered tool names and hints (populated on `checkMcpServer`). */
  readonly toolDetails?: readonly McpToolSummary[]
}

export interface RelayedMcpTool {
  /** Safe flat name for relayed backends (Claude Code, Codex, Pi, ACP). */
  readonly name: string
  /** Native tool name (`${server}.${tool}`). */
  readonly nativeName: string
  readonly server: string
  readonly tool: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
  readonly approval: boolean
  execute(input: unknown, context: { readonly signal?: AbortSignal }): Promise<unknown>
}

export interface ConfiguredMcp {
  readonly tools: readonly NativeTool[]
  readonly relayedTools?: readonly RelayedMcpTool[]
  readonly status: readonly McpServerStatus[]
  close(): Promise<void>
}

export type McpConnect = (options: McpStdioClientOptions) => Promise<Pick<McpClient, "listTools" | "callTool" | "close" | "server">>
export type McpConnectHttp = (options: McpHttpClientOptions) => Promise<Pick<McpClient, "listTools" | "callTool" | "close" | "server">>

const CONNECT_TIMEOUT_MS = 20_000
// A tool call is a build or a browser run, not a handshake; this is the longest the client allows.
const CALL_TIMEOUT_MS = 120_000

export const NO_CONFIGURED_MCP: ConfiguredMcp = Object.freeze({ tools: Object.freeze([]), relayedTools: Object.freeze([]), status: Object.freeze([]), close: async () => undefined })

export async function connectConfiguredMcp(
  servers: readonly BehaviorMcpServer[],
  cwd: string,
  connect: McpConnect = (options) => McpClient.connect(options),
  connectHttp: McpConnectHttp = (options) => McpClient.connectHttp(options),
  environment: Readonly<Record<string, string | undefined>> = process.env,
  signIns?: McpSignIns,
  variables?: McpVariables,
  options?: { readonly includeToolDetails?: boolean },
): Promise<ConfiguredMcp> {
  if (servers.length === 0) return NO_CONFIGURED_MCP
  const clients: Pick<McpClient, "close">[] = []
  const results = await Promise.all(servers.map(async (server): Promise<{ readonly status: McpServerStatus; readonly tools: readonly NativeTool[]; readonly relayedTools: readonly RelayedMcpTool[] }> => {
    if (!server.enabled) return { status: Object.freeze({ name: server.name, state: "off", tools: 0 }), tools: [], relayedTools: [] }
    let client: Awaited<ReturnType<McpConnect>> | undefined
    try {
      if (server.transport === "http") {
        const token = server.bearerEnv === undefined ? undefined : ((await variables?.value(server.name, server.bearerEnv)) ?? environment[server.bearerEnv])
        if (server.bearerEnv !== undefined && (token === undefined || token.length === 0)) return { status: Object.freeze({ name: server.name, state: "failed", tools: 0, code: "MCP_TOKEN_MISSING" }), tools: [], relayedTools: [] }
        // A token named in the environment wins over a sign-in; the person set it on purpose.
        const signedIn = token === undefined && signIns !== undefined && (await signIns.stored(server.url))
        const url = server.url
        // The address was confirmed by the person who added the server, so a remote one is allowed.
        client = await connectHttp({
          url,
          allowRemote: true,
          timeoutMs: CONNECT_TIMEOUT_MS,
          callTimeoutMs: CALL_TIMEOUT_MS,
          ...(token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } }),
          ...(signedIn ? { authorization: (signal: AbortSignal) => signIns!.token(url, signal) } : {}),
        })
      } else {
        // A value kept for this server goes to it directly; the other names are read from the environment.
        const kept: Record<string, string> = {}
        for (const name of server.env) {
          const value = await variables?.value(server.name, name)
          if (value !== undefined) kept[name] = value
        }
        client = await connect({ command: server.command, args: server.args, cwd, inherit: server.env.filter((name) => kept[name] === undefined), ...(Object.keys(kept).length === 0 ? {} : { env: kept }), timeoutMs: CONNECT_TIMEOUT_MS, callTimeoutMs: CALL_TIMEOUT_MS })
      }
      // The configured name, not the one the server reports, so two servers can never claim one name.
      const entries = await createMcpToolEntries(client as McpClient, { namespace: server.name, ...(server.readOnlyTools === undefined ? {} : { readOnlyTools: server.readOnlyTools }) })
      const tools = entries.map((entry) => entry.native)
      const relayedTools = entries.map((entry): RelayedMcpTool => Object.freeze({
        name: sanitizeRelayToolName(entry.server, entry.tool),
        nativeName: entry.native.name,
        server: entry.server,
        tool: entry.tool,
        description: entry.description,
        inputSchema: entry.inputSchema,
        approval: entry.approval,
        execute: (input: unknown, context: { readonly signal?: AbortSignal }) => Promise.resolve(entry.native.execute(input, { cwd, signal: context.signal ?? new AbortController().signal })),
      }))
      let toolDetails: readonly McpToolSummary[] | undefined
      if (options?.includeToolDetails === true) {
        const descriptors = await client.listTools().catch(() => [])
        toolDetails = Object.freeze(
          descriptors.slice(0, 256).map((descriptor) =>
            Object.freeze({
              name: descriptor.name,
              ...(descriptor.annotations?.readOnlyHint === undefined ? {} : { readOnlyHint: descriptor.annotations.readOnlyHint }),
              ...(descriptor.annotations?.destructiveHint === undefined ? {} : { destructiveHint: descriptor.annotations.destructiveHint }),
            }),
          ),
        )
      }
      clients.push(client)
      return { status: Object.freeze({ name: server.name, state: "ready", tools: tools.length, ...(toolDetails === undefined ? {} : { toolDetails }) }), tools, relayedTools }
    } catch (error) {
      await client?.close().catch(() => undefined)
      const code = codeOf(error)
      // A refused request to a server with no token named for it is one a sign-in can fix.
      const shown = code === "MCP_UNAUTHORIZED" && server.transport === "http" ? (server.bearerEnv === undefined ? "MCP_SIGN_IN_REQUIRED" : "MCP_TOKEN_REJECTED") : code
      return { status: Object.freeze({ name: server.name, state: "failed", tools: 0, code: shown }), tools: [], relayedTools: [] }
    }
  }))
  const uniqueRelayed = disambiguateRelayNames(results.flatMap((result) => result.relayedTools))
  return Object.freeze({
    tools: Object.freeze(results.flatMap((result) => result.tools)),
    relayedTools: Object.freeze(uniqueRelayed),
    status: Object.freeze(results.map((result) => result.status)),
    close: async () => {
      await Promise.all(clients.map((client) => client.close().catch(() => undefined)))
    },
  })
}

function sanitizeRelayToolName(server: string, tool: string): string {
  const safe = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, "_").replace(/^_+|_+$/g, "")
  const left = safe(server) || "mcp"
  const right = safe(tool) || "tool"
  return `${left}__${right}`.slice(0, 64)
}

function disambiguateRelayNames(tools: readonly RelayedMcpTool[]): readonly RelayedMcpTool[] {
  const seen = new Map<string, number>()
  return tools.map((tool) => {
    const count = seen.get(tool.name) ?? 0
    seen.set(tool.name, count + 1)
    if (count === 0) return tool
    const suffix = `_${count + 1}`
    return Object.freeze({ ...tool, name: `${tool.name.slice(0, 64 - suffix.length)}${suffix}` })
  })
}

function codeOf(error: unknown): string {
  const code = error !== null && typeof error === "object" && "code" in error ? (error as { readonly code?: unknown }).code : undefined
  return typeof code === "string" && /^MCP_[A-Z_]{1,60}$/.test(code) ? code : "MCP_START_FAILED"
}

/**
 * The servers' tools as this thread's role may use them: Off leaves a server out, Read keeps
 * the tools admitted by the person's readOnlyTools list, Ask makes every tool ask.
 */
export function grantConfiguredMcp(configured: ConfiguredMcp, grants: IntegrationGrants | undefined): ConfiguredMcp {
  if (grants === undefined) return configured
  const serverOf = (tool: NativeTool): string => tool.name.slice(0, tool.name.indexOf("."))
  const tools = configured.tools.flatMap((tool): NativeTool[] => {
    const grant = grantOf(grants, mcpGrantKey(serverOf(tool)))
    if (grant === "off" || (grant === "read" && tool.requiresApproval === true)) return []
    return grant === "ask" ? [Object.freeze({ ...tool, requiresApproval: true })] : [tool]
  })
  const relayedTools = (configured.relayedTools ?? []).flatMap((tool): RelayedMcpTool[] => {
    const grant = grantOf(grants, mcpGrantKey(tool.server))
    if (grant === "off" || (grant === "read" && tool.approval)) return []
    return grant === "ask" ? [Object.freeze({ ...tool, approval: true })] : [tool]
  })
  const status = configured.status.map((entry) => (entry.state === "ready" && grantOf(grants, mcpGrantKey(entry.name)) === "off" ? Object.freeze({ name: entry.name, state: "off" as const, tools: 0 }) : entry))
  return Object.freeze({ tools: Object.freeze(tools), relayedTools: Object.freeze(relayedTools), status: Object.freeze(status), close: configured.close })
}
