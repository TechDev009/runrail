import { describe, expect, test } from "bun:test"
import { MemoryCredentialVault } from "../../src/auth/vault.ts"
import { connectConfiguredMcp, type McpConnect, type McpConnectHttp } from "../../src/mcp/configured.ts"
import { isMcpVariableId, mcpVariableId, McpVariableStore } from "../../src/mcp/variables.ts"

const fakeClient = { server: { name: "x", version: "1" }, listTools: async () => [], callTool: async () => ({ content: [] }), close: async () => undefined } as never

describe("values kept for MCP variables", () => {
  test("a value is stored per server and name, reported by name, and cleared", async () => {
    const store = new McpVariableStore(new MemoryCredentialVault())
    await store.set(mcpVariableId("linear", "LINEAR_API_KEY"), "lin_secret")
    expect(await store.value("linear", "LINEAR_API_KEY")).toBe("lin_secret")
    expect(await store.value("other", "LINEAR_API_KEY")).toBeUndefined()
    expect(await store.status("linear", ["LINEAR_API_KEY", "OTHER"])).toEqual(["LINEAR_API_KEY"])
    expect(await store.clear("linear", ["LINEAR_API_KEY", "OTHER"])).toEqual(["LINEAR_API_KEY"])
    expect(await store.value("linear", "LINEAR_API_KEY")).toBeUndefined()
  })

  test("bad ids, names, and values are refused", async () => {
    const store = new McpVariableStore(new MemoryCredentialVault())
    for (const id of ["mcp-var:Bad:NAME", "mcp-var:ok:1bad", "mcp-var:ok", "account:ok:NAME", "mcp-var:ok:NAME:extra"]) expect(isMcpVariableId(id)).toBe(false)
    await expect(store.set("mcp-var:ok:NAME", "")).rejects.toThrow()
    await expect(store.set("mcp-var:ok:NAME", "line\nbreak")).rejects.toThrow()
    await expect(store.set("mcp-var:ok:NAME", "x".repeat(4_097))).rejects.toThrow()
    await expect(store.status("ok", ["NOT OK"])).rejects.toThrow()
    await expect(store.status("Bad", ["NAME"])).rejects.toThrow()
  })
})

describe("a server starts with the values kept for it", () => {
  test("a program gets its kept values directly and the rest from the environment", async () => {
    const store = new McpVariableStore(new MemoryCredentialVault())
    await store.set(mcpVariableId("db", "DB_TOKEN"), "kept")
    let seen: Parameters<McpConnect>[0] | undefined
    const connect: McpConnect = async (options) => {
      seen = options
      return fakeClient
    }
    await connectConfiguredMcp([{ transport: "stdio", name: "db", command: "db-mcp", args: [], env: ["DB_TOKEN", "OTHER"], enabled: true }], "/tmp", connect, undefined, {}, undefined, store)
    expect(seen?.env).toEqual({ DB_TOKEN: "kept" })
    expect(seen?.inherit).toEqual(["OTHER"])
  })

  test("with nothing kept, the environment path is unchanged", async () => {
    const store = new McpVariableStore(new MemoryCredentialVault())
    let seen: Parameters<McpConnect>[0] | undefined
    const connect: McpConnect = async (options) => {
      seen = options
      return fakeClient
    }
    await connectConfiguredMcp([{ transport: "stdio", name: "db", command: "db-mcp", args: [], env: ["DB_TOKEN"], enabled: true }], "/tmp", connect, undefined, {}, undefined, store)
    expect(seen?.env).toBeUndefined()
    expect(seen?.inherit).toEqual(["DB_TOKEN"])
  })

  test("an address gets the kept token, which wins over the environment, and a missing one is reported", async () => {
    const store = new McpVariableStore(new MemoryCredentialVault())
    const headers: unknown[] = []
    const connectHttp: McpConnectHttp = async (options) => {
      headers.push(options.headers)
      return fakeClient
    }
    const server = { transport: "http" as const, name: "api", url: "https://mcp.example.com/mcp", bearerEnv: "API_TOKEN", enabled: true }
    const missing = await connectConfiguredMcp([server], "/tmp", undefined, connectHttp, {}, undefined, store)
    expect(missing.status[0]?.code).toBe("MCP_TOKEN_MISSING")
    await store.set(mcpVariableId("api", "API_TOKEN"), "kept")
    await connectConfiguredMcp([server], "/tmp", undefined, connectHttp, { API_TOKEN: "from-shell" }, undefined, store)
    await connectConfiguredMcp([server], "/tmp", undefined, connectHttp, { API_TOKEN: "from-shell" })
    expect(headers).toEqual([{ authorization: "Bearer kept" }, { authorization: "Bearer from-shell" }])
  })
})
