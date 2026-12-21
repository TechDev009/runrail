import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  DEFAULT_MCP_REGISTRY_URL,
  deriveMcpServerName,
  installMcpServer,
  listInstalledMcpServers,
  McpInstallError,
  McpRegistryError,
  searchMcpRegistry,
  uninstallMcpServer,
  validateMcpRegistryUrl,
} from "../../src/mcp/index.ts"

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("MCP Registry", () => {
  test("validates registry URLs and rejects invalid values", () => {
    expect(validateMcpRegistryUrl(DEFAULT_MCP_REGISTRY_URL)).toBe(DEFAULT_MCP_REGISTRY_URL)
    expect(() => validateMcpRegistryUrl("not-a-url")).toThrow(McpRegistryError)
  })

  test("derives valid MCP_SERVER_NAME slugs from reverse-DNS identifiers", () => {
    expect(deriveMcpServerName("io.github.modelcontextprotocol/filesystem")).toBe("filesystem")
    expect(deriveMcpServerName("org.example/My_Server.v2!")).toBe("my_server-v2")
    expect(deriveMcpServerName("123-numeric")).toBe("mcp-123-numeric")
    expect(deriveMcpServerName(`server${"-".repeat(50_000)}`)).toBe("server")
  })

  test("normalizes official v0 registry responses (http remote + stdio packages)", async () => {
    const mockFetch = async () =>
      new Response(
        JSON.stringify({
          servers: [
            {
              server: {
                name: "io.github.github/github-mcp-server",
                description: "GitHub MCP server",
                version: "1.2.3",
                remotes: [
                  {
                    url: DEFAULT_MCP_REGISTRY_URL,
                    headers: [{ name: "GITHUB_PERSONAL_ACCESS_TOKEN" }],
                  },
                ],
              },
            },
            {
              server: {
                name: "io.github.example/fs-tools",
                description: "Local filesystem helper for GitHub repos",
                version: "0.4.0",
                packages: [
                  {
                    registryType: "npm",
                    identifier: "@example/fs-mcp",
                    environmentVariables: [{ name: "API_TOKEN" }],
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )

    const result = await searchMcpRegistry({ query: "github", fetchImpl: mockFetch as unknown as typeof fetch })
    expect(result.total).toBe(2)
    expect(result.servers[0]?.transport).toBe("http")
    expect(result.servers[0]?.envVars).toEqual(["GITHUB_PERSONAL_ACCESS_TOKEN"])
    expect(result.servers[1]?.transport).toBe("stdio")
    expect(result.servers[1]?.command).toBe("npx")
    expect(result.servers[1]?.args).toEqual(["-y", "@example/fs-mcp"])
    expect(result.servers[1]?.envVars).toEqual(["API_TOKEN"])
  })

  test("requests version=latest and keeps only the latest version per server", async () => {
    let requestedUrl = ""
    const mockFetch = async (input: string | URL | Request) => {
      requestedUrl = String(input)
      return new Response(
        JSON.stringify({
          servers: [
            {
              server: {
                name: "io.github.example/my-mcp",
                description: "Older release",
                version: "1.2.0",
                remotes: [{ url: "https://example.com/mcp" }],
              },
              _meta: { "io.modelcontextprotocol.registry/official": { isLatest: false } },
            },
            {
              server: {
                name: "io.github.example/my-mcp",
                description: "Latest release",
                version: "1.10.0",
                remotes: [{ url: "https://example.com/mcp" }],
              },
              _meta: { "io.modelcontextprotocol.registry/official": { isLatest: true } },
            },
            {
              server: {
                name: "io.github.example/my-mcp",
                description: "Another older release",
                version: "1.9.0",
                remotes: [{ url: "https://example.com/mcp" }],
              },
            },
            {
              server: {
                name: "io.github.example/no-meta-mcp",
                description: "Unmarked older",
                version: "0.9.0",
                remotes: [{ url: "https://example.com/other" }],
              },
            },
            {
              server: {
                name: "io.github.example/no-meta-mcp",
                description: "Unmarked newer",
                version: "0.10.0",
                remotes: [{ url: "https://example.com/other" }],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }

    const result = await searchMcpRegistry({ query: "mcp", fetchImpl: mockFetch as unknown as typeof fetch })
    expect(new URL(requestedUrl).searchParams.get("version")).toBe("latest")
    expect(result.total).toBe(2)
    expect(result.servers.map((s) => `${s.name}@${s.version}`)).toEqual([
      "io.github.example/my-mcp@1.10.0",
      "io.github.example/no-meta-mcp@0.10.0",
    ])
  })

  test("installs, lists, and uninstalls servers while requiring approvalGranted", async () => {
    const workspaceRoot = await makeTempDir("runrail-mcp-ws-")
    const userConfigPath = join(await makeTempDir("runrail-mcp-user-"), "mcp.json")

    await expect(
      installMcpServer({
        workspaceRoot,
        userConfigPath,
        approvalGranted: false,
        server: {
          name: "github",
          transport: "http",
          url: DEFAULT_MCP_REGISTRY_URL,
          bearerEnv: "GITHUB_TOKEN",
        },
      }),
    ).rejects.toThrow(McpInstallError)

    const installed = await installMcpServer({
      workspaceRoot,
      userConfigPath,
      scope: "project",
      approvalGranted: true,
      server: {
        name: "github",
        transport: "http",
        url: DEFAULT_MCP_REGISTRY_URL,
        bearerEnv: "GITHUB_TOKEN",
      },
    })

    expect(installed.server.name).toBe("github")
    expect(installed.installed).toHaveLength(1)
    expect(installed.installed[0]?.scope).toBe("project")

    const raw = await readFile(installed.file, "utf8")
    expect(JSON.parse(raw).version).toBe(1)

    await expect(
      installMcpServer({
        workspaceRoot,
        userConfigPath,
        approvalGranted: true,
        server: {
          name: "bad-env",
          transport: "http",
          url: DEFAULT_MCP_REGISTRY_URL,
          bearerEnv: "invalid env name",
        },
      }),
    ).rejects.toThrow(McpInstallError)

    const removed = await uninstallMcpServer({
      workspaceRoot,
      userConfigPath,
      scope: "project",
      approvalGranted: true,
      name: "github",
    })
    expect(removed.removed).toBe(true)
    expect(await listInstalledMcpServers(workspaceRoot, { userConfigPath })).toHaveLength(0)
  })
})
