import type { CredentialVault } from "../auth/vault.ts"

/**
 * Values the person typed for the variables an MCP server names (a token, an API key), kept in the
 * credential vault under the server's own name. A stored value wins over the same variable in the
 * environment: the person put it there for this server. Nothing reads a value back except the
 * start of the server that names it.
 */

export interface McpVariables {
  /** The value kept for one of the server's variables, if any. */
  value(server: string, name: string): Promise<string | undefined>
}

const SERVER_NAME = /^[a-z][a-z0-9_-]{0,31}$/
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const MAX_VALUE_BYTES = 4_096
const MAX_NAMES = 32

export function isMcpVariableId(value: unknown): value is string {
  return typeof value === "string" && parseMcpVariableId(value) !== undefined
}

export function parseMcpVariableId(value: string): { readonly server: string; readonly name: string } | undefined {
  const match = /^mcp-var:([a-z][a-z0-9_-]{0,31}):([A-Za-z_][A-Za-z0-9_]{0,63})$/.exec(value)
  return match === null ? undefined : { server: match[1]!, name: match[2]! }
}

export function mcpVariableId(server: string, name: string): string {
  if (!SERVER_NAME.test(server) || !VARIABLE_NAME.test(name)) throw new TypeError("MCP variable is invalid")
  return `mcp-var:${server}:${name}`
}

export class McpVariableStore implements McpVariables {
  readonly #vault: CredentialVault

  constructor(vault: CredentialVault) {
    this.#vault = vault
  }

  async value(server: string, name: string): Promise<string | undefined> {
    const stored = await this.#vault.get(mcpVariableId(server, name)).catch(() => undefined)
    return stored?.kind === "api-key" && stored.secret.length > 0 ? stored.secret : undefined
  }

  async set(id: string, secret: string): Promise<{ readonly server: string; readonly name: string; readonly stored: true }> {
    const parsed = parseMcpVariableId(id)
    if (parsed === undefined) throw new TypeError("MCP variable is invalid")
    if (secret.length === 0 || Buffer.byteLength(secret, "utf8") > MAX_VALUE_BYTES || /[\0-\x1f\x7f]/.test(secret)) throw new TypeError("MCP variable value is invalid")
    await this.#vault.set(id, { kind: "api-key", secret })
    return { ...parsed, stored: true }
  }

  /** Which of the named variables have a value kept; never the values. */
  async status(server: string, names: readonly string[]): Promise<readonly string[]> {
    checkNames(server, names)
    const found = await Promise.all(names.map(async (name) => ((await this.value(server, name)) === undefined ? undefined : name)))
    return found.filter((name): name is string => name !== undefined)
  }

  async clear(server: string, names: readonly string[]): Promise<readonly string[]> {
    checkNames(server, names)
    const had = await this.status(server, names)
    await Promise.all(names.map((name) => this.#vault.delete(mcpVariableId(server, name))))
    return had
  }
}

function checkNames(server: string, names: readonly string[]): void {
  if (!SERVER_NAME.test(server) || names.length > MAX_NAMES || names.some((name) => !VARIABLE_NAME.test(name))) throw new TypeError("MCP variable is invalid")
}
