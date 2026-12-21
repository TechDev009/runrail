import { describe, expect, test } from "bun:test"
import { connectConfiguredMcp, grantConfiguredMcp } from "../../src/mcp/configured.ts"
import { piConfiguredMcpExtensionSource } from "../../src/mcp/pi.ts"
import { CONFIGURED_MCP_SERVER, configuredMcpPermissions } from "../../src/mcp/relay.ts"

function fakeClient(tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown>; annotations?: Record<string, boolean> }>) {
  return {
    server: { name: "fake" },
    listTools: async () => tools,
    callTool: async (name: string, args: unknown) => ({ content: [{ type: "text", text: `called:${name}:${JSON.stringify(args)}` }] }),
    close: async () => undefined,
  } as never
}

describe("configured MCP relay", () => {
  test("preserves inputSchema and enforces readOnlyTools without trusting remote readOnlyHint", async () => {
    const server = {
      transport: "stdio" as const,
      name: "docs",
      command: "node",
      args: [],
      env: [],
      enabled: true,
      readOnlyTools: ["search"],
    }
    const configured = await connectConfiguredMcp(
      [server],
      "/tmp",
      async () =>
        fakeClient([
          { name: "search", description: "Search docs", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } },
          { name: "delete_page", description: "Delete page", inputSchema: { type: "object", properties: { id: { type: "string" } } }, annotations: { readOnlyHint: true } },
        ]),
    )
    try {
      const relayed = configured.relayedTools ?? []
      expect(relayed).toHaveLength(2)
      const search = relayed.find((t) => t.tool === "search")!
      const del = relayed.find((t) => t.tool === "delete_page")!
      expect(search.name).toBe("docs__search")
      expect(search.nativeName).toBe("docs.search")
      expect(search.approval).toBe(false)
      expect(search.inputSchema).toEqual({ type: "object", properties: { q: { type: "string" } }, required: ["q"] })
      // Remote readOnlyHint does NOT waive approval.
      expect(del.approval).toBe(true)
      expect(await search.execute({ q: "mcp" }, {})).toBe('called:search:{"q":"mcp"}')
    } finally {
      await configured.close()
    }
  })

  test("grantConfiguredMcp filters tools and relayedTools identically for off, read, ask, write", async () => {
    const server = {
      transport: "stdio" as const,
      name: "notion",
      command: "node",
      args: [],
      env: [],
      enabled: true,
      readOnlyTools: ["search"],
    }
    const configured = await connectConfiguredMcp(
      [server],
      "/tmp",
      async () =>
        fakeClient([
          { name: "search", inputSchema: { type: "object" } },
          { name: "update_page", inputSchema: { type: "object" } },
        ]),
    )
    try {
      const off = grantConfiguredMcp(configured, { "mcp:notion": "off" })
      expect(off.tools).toHaveLength(0)
      expect(off.relayedTools).toHaveLength(0)
      expect(off.status[0]?.state).toBe("off")

      const read = grantConfiguredMcp(configured, { "mcp:notion": "read" })
      expect(read.tools.map((t) => t.name)).toEqual(["notion.search"])
      expect((read.relayedTools ?? []).map((t) => t.name)).toEqual(["notion__search"])
      expect(read.relayedTools?.[0]?.approval).toBe(false)

      const ask = grantConfiguredMcp(configured, { "mcp:notion": "ask" })
      expect(ask.tools.every((t) => t.requiresApproval === true)).toBe(true)
      expect((ask.relayedTools ?? []).every((t) => t.approval === true)).toBe(true)

      const write = grantConfiguredMcp(configured, { "mcp:notion": "write" })
      expect(write.tools.map((t) => t.name).sort()).toEqual(["notion.search", "notion.update_page"])
      expect((write.relayedTools ?? []).map((t) => t.name).sort()).toEqual(["notion__search", "notion__update_page"])
      expect(write.relayedTools?.find((t) => t.tool === "search")?.approval).toBe(false)
      expect(write.relayedTools?.find((t) => t.tool === "update_page")?.approval).toBe(true)

      const perms = configuredMcpPermissions(write.relayedTools ?? [])
      expect(perms.allowedTools).toEqual([`mcp__${CONFIGURED_MCP_SERVER}`])
      expect(perms.askTools).toEqual([`mcp__${CONFIGURED_MCP_SERVER}__notion__update_page`])
    } finally {
      await configured.close()
    }
  })

  test("piConfiguredMcpExtensionSource targets /mcp-tools and escapes metadata", () => {
    const source = piConfiguredMcpExtensionSource("/tmp/endpoint.json", [
      {
        name: "docs__search",
        nativeName: "docs.search",
        server: "docs",
        tool: "search",
        description: 'Search "docs" safely',
        inputSchema: { type: "object", properties: { q: { type: "string" } } },
        approval: false,
        execute: async () => "",
      },
    ])
    expect(source).toContain('endpoint.url + "/mcp-tools"')
    expect(source).toContain('"name":"docs__search"')
    expect(source).toContain('"description":"Search \\"docs\\" safely"')
  })
})
