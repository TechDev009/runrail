import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { MAX_MCP_SERVERS, MCP_SERVER_NAME, type BehaviorMcpServer } from "../behavior/config.ts"

/**
 * Installs and removes MCP server definitions in project (`.runrail/mcp.json`)
 * or user (`~/.runrail/mcp.json`) scope. Secrets are never persisted here —
 * only environment variable names (`env` / `bearerEnv`).
 */

export type McpInstallScope = "project" | "user"

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const MAX_CONFIG_BYTES = 256 * 1024

export interface InstalledMcpServerRecord {
  readonly scope: McpInstallScope
  readonly server: BehaviorMcpServer
}

export interface InstallMcpServerOptions {
  readonly workspaceRoot: string
  readonly scope?: McpInstallScope
  readonly userConfigPath?: string
  readonly approvalGranted: boolean
  readonly server: {
    readonly name: string
    readonly transport: "http" | "stdio"
    readonly url?: string
    readonly bearerEnv?: string
    readonly command?: string
    readonly args?: readonly string[]
    readonly env?: readonly string[]
    readonly enabled?: boolean
  }
}

export interface UninstallMcpServerOptions {
  readonly workspaceRoot: string
  readonly scope?: McpInstallScope
  readonly userConfigPath?: string
  readonly approvalGranted: boolean
  readonly name: string
}

export class McpInstallError extends Error {
  constructor(
    readonly code: "MCP_APPROVAL_REQUIRED" | "MCP_INVALID_SERVER" | "MCP_LIMIT_EXCEEDED" | "MCP_NOT_FOUND",
    message: string,
  ) {
    super(message)
    this.name = "McpInstallError"
  }
}

export function mcpServersFileForScope(workspaceRoot: string, scope: McpInstallScope, userConfigPath?: string): string {
  return scope === "user"
    ? (userConfigPath ?? join(homedir(), ".runrail", "mcp.json"))
    : join(workspaceRoot, ".runrail", "mcp.json")
}

export async function listInstalledMcpServers(
  workspaceRoot: string,
  options: { readonly userConfigPath?: string } = {},
): Promise<readonly InstalledMcpServerRecord[]> {
  const [project, user] = await Promise.all([
    readServersFile(mcpServersFileForScope(workspaceRoot, "project", options.userConfigPath)),
    readServersFile(mcpServersFileForScope(workspaceRoot, "user", options.userConfigPath)),
  ])
  return Object.freeze([
    ...project.map((server) => Object.freeze({ scope: "project" as const, server })),
    ...user.map((server) => Object.freeze({ scope: "user" as const, server })),
  ])
}

export async function installMcpServer(options: InstallMcpServerOptions): Promise<{
  readonly server: BehaviorMcpServer
  readonly scope: McpInstallScope
  readonly file: string
  readonly installed: readonly InstalledMcpServerRecord[]
}> {
  if (options.approvalGranted !== true) {
    throw new McpInstallError("MCP_APPROVAL_REQUIRED", "approvalGranted must be true to install an MCP server")
  }
  const scope: McpInstallScope = options.scope ?? "project"
  const server = validateServerEntry(options.server)
  const file = mcpServersFileForScope(options.workspaceRoot, scope, options.userConfigPath)
  const existing = await readServersFile(file)
  const next = existing.filter((entry) => entry.name !== server.name)
  if (next.length >= MAX_MCP_SERVERS) {
    throw new McpInstallError("MCP_LIMIT_EXCEEDED", `at most ${MAX_MCP_SERVERS} MCP servers can be configured per scope`)
  }
  next.push(server)
  await writeServersFile(file, next)
  return {
    server,
    scope,
    file,
    installed: await listInstalledMcpServers(options.workspaceRoot, { userConfigPath: options.userConfigPath }),
  }
}

export async function uninstallMcpServer(options: UninstallMcpServerOptions): Promise<{
  readonly removed: boolean
  readonly name: string
  readonly scope: McpInstallScope
  readonly installed: readonly InstalledMcpServerRecord[]
}> {
  if (options.approvalGranted !== true) {
    throw new McpInstallError("MCP_APPROVAL_REQUIRED", "approvalGranted must be true to uninstall an MCP server")
  }
  const scope: McpInstallScope = options.scope ?? "project"
  if (!MCP_SERVER_NAME.test(options.name)) {
    throw new McpInstallError("MCP_INVALID_SERVER", "MCP server name is invalid")
  }
  const file = mcpServersFileForScope(options.workspaceRoot, scope, options.userConfigPath)
  const existing = await readServersFile(file)
  const next = existing.filter((entry) => entry.name !== options.name)
  const removed = next.length !== existing.length
  if (removed) await writeServersFile(file, next)
  return {
    removed,
    name: options.name,
    scope,
    installed: await listInstalledMcpServers(options.workspaceRoot, { userConfigPath: options.userConfigPath }),
  }
}

function validateServerEntry(raw: InstallMcpServerOptions["server"]): BehaviorMcpServer {
  if (!MCP_SERVER_NAME.test(raw.name)) {
    throw new McpInstallError("MCP_INVALID_SERVER", "MCP server name must match /^[a-z][a-z0-9_-]{0,31}$/")
  }
  const enabled = raw.enabled ?? true
  if (raw.transport === "http") {
    if (typeof raw.url !== "string" || raw.url.trim().length === 0 || raw.url.length > 2_048) {
      throw new McpInstallError("MCP_INVALID_SERVER", "HTTP MCP server requires a valid url")
    }
    let parsed: URL
    try {
      parsed = new URL(raw.url.trim())
    } catch {
      throw new McpInstallError("MCP_INVALID_SERVER", "HTTP MCP server url is invalid")
    }
    const loopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]"
    if (parsed.username.length > 0 || parsed.password.length > 0 || !(parsed.protocol === "https:" || (parsed.protocol === "http:" && loopback))) {
      throw new McpInstallError("MCP_INVALID_SERVER", "HTTP MCP server url must be https (or loopback http) without credentials")
    }
    const bearerEnv = raw.bearerEnv?.trim()
    if (bearerEnv !== undefined && bearerEnv.length > 0 && !ENV_NAME_RE.test(bearerEnv)) {
      throw new McpInstallError("MCP_INVALID_SERVER", "bearerEnv must be a valid environment variable name")
    }
    return Object.freeze({
      transport: "http" as const,
      name: raw.name,
      url: parsed.href,
      ...(bearerEnv !== undefined && bearerEnv.length > 0 ? { bearerEnv } : {}),
      enabled,
    })
  }
  if (raw.transport === "stdio") {
    const command = typeof raw.command === "string" ? raw.command.trim() : ""
    if (command.length === 0 || command.length > 256 || /\s/.test(command) || command.startsWith("-")) {
      throw new McpInstallError("MCP_INVALID_SERVER", "stdio MCP server requires a single executable command")
    }
    const args = raw.args ?? []
    if (!Array.isArray(args) || args.length > 32 || args.some((a) => typeof a !== "string" || a.length > 4_096 || a.includes("\0"))) {
      throw new McpInstallError("MCP_INVALID_SERVER", "stdio MCP server args are invalid")
    }
    const env = raw.env ?? []
    if (!Array.isArray(env) || env.length > 16 || env.some((e) => typeof e !== "string" || !ENV_NAME_RE.test(e))) {
      throw new McpInstallError("MCP_INVALID_SERVER", "stdio MCP server env must contain valid environment variable names only")
    }
    return Object.freeze({
      transport: "stdio" as const,
      name: raw.name,
      command,
      args: Object.freeze([...args]),
      env: Object.freeze([...env]),
      enabled,
    })
  }
  throw new McpInstallError("MCP_INVALID_SERVER", "transport must be 'http' or 'stdio'")
}

async function readServersFile(filePath: string): Promise<BehaviorMcpServer[]> {
  let raw: string
  try {
    raw = await readFile(filePath, "utf8")
  } catch (error) {
    if (isNotFound(error)) return []
    throw error
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_CONFIG_BYTES) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (parsed === null || typeof parsed !== "object" || !Array.isArray((parsed as { servers?: unknown }).servers)) {
    return []
  }
  const out: BehaviorMcpServer[] = []
  for (const item of (parsed as { servers: unknown[] }).servers) {
    if (item === null || typeof item !== "object") continue
    const rec = item as Record<string, unknown>
    try {
      const transport = rec.transport === "http" ? "http" : rec.transport === "stdio" ? "stdio" : undefined
      if (transport === undefined || typeof rec.name !== "string") continue
      out.push(validateServerEntry({
        name: rec.name,
        transport,
        ...(typeof rec.url === "string" ? { url: rec.url } : {}),
        ...(typeof rec.bearerEnv === "string" ? { bearerEnv: rec.bearerEnv } : {}),
        ...(typeof rec.command === "string" ? { command: rec.command } : {}),
        ...(Array.isArray(rec.args) ? { args: rec.args as string[] } : {}),
        ...(Array.isArray(rec.env) ? { env: rec.env as string[] } : {}),
        ...(typeof rec.enabled === "boolean" ? { enabled: rec.enabled } : {}),
      }))
    } catch {
      // Skip malformed records rather than blocking the list.
    }
  }
  return out
}

async function writeServersFile(filePath: string, servers: readonly BehaviorMcpServer[]): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, `${JSON.stringify({ version: 1, servers }, null, 2)}\n`, "utf8")
  await rename(tmp, filePath)
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT"
}
