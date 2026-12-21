import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  DEFAULT_ORCA_CATALOGS,
  OrcaPluginError,
  OrcaPluginStore,
  addOrcaCatalog,
  catalogJsonUrlFor,
  classifyOrcaPluginCompatibility,
  computeOrcaContentHash,
  dispatchOrcaHostCall,
  listOrcaCatalogs,
  orcaHarnessesFromPlugins,
  orcaMcpServersFromPlugins,
  orcaPanelsFromPlugins,
  orcaSyntaxesFromPlugins,
  orcaThemesFromPlugins,
  parseOrcaPluginManifest,
  removeOrcaCatalog,
  searchOrcaCatalogs,
} from "../../src/plugins/orca/index.ts"
import { createWorkspacePolicy } from "../../src/workspace/policy.ts"

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createSamplePluginDir(parent: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const dir = join(parent, "sample-orca-plugin")
  await mkdir(join(dir, "themes"), { recursive: true })
  await mkdir(join(dir, "syntaxes"), { recursive: true })
  await mkdir(join(dir, "panels"), { recursive: true })

  const manifest = {
    manifestVersion: 2,
    id: "acme-orca-kit",
    name: "Acme Orca Kit",
    version: "1.2.0",
    description: "Theme, syntax, MCP, harness, and sandboxed panel.",
    execution: "sandboxed-ui",
    capabilities: ["storage:own", "settings:own", "workspace:read", "agent:read", "notifications:show"],
    contributes: {
      themes: [{ id: "acme-dark", label: "Acme Dark", uiTheme: "dark", path: "themes/acme-dark.json" }],
      syntaxes: [{ id: "acme-dsl", scopeName: "source.acmedsl", extensions: [".acme"], path: "syntaxes/acme.tmLanguage.json" }],
      mcpServers: [{ name: "acme-mcp", transport: "stdio", command: "npx", args: ["-y", "acme-mcp"] }],
      agentHarnesses: [{ id: "acme-cli", name: "Acme CLI", command: "acme", args: ["chat"] }],
      panels: [{ id: "notes", title: "Acme Notes", ui: "html", entry: "panels/notes.html" }],
      settings: [{ key: "compact", type: "boolean", default: false, description: "Compact layout" }],
    },
    ...overrides,
  }

  await writeFile(join(dir, "orca-plugin.json"), JSON.stringify(manifest, null, 2), "utf8")
  await writeFile(
    join(dir, "themes/acme-dark.json"),
    JSON.stringify({ name: "Acme Dark", type: "dark", colors: { background: "#0d1117", foreground: "#e6edf3", accent: "#3b82f6" } }),
    "utf8",
  )
  await writeFile(
    join(dir, "syntaxes/acme.tmLanguage.json"),
    JSON.stringify({ scopeName: "source.acmedsl", patterns: [{ name: "keyword.control", match: "\\b(rule|when|then)\\b" }] }),
    "utf8",
  )
  await writeFile(
    join(dir, "panels/notes.html"),
    "<!doctype html><html><body><h1>Acme Notes</h1></body></html>",
    "utf8",
  )
  return dir
}

describe("Orca plugin manifest & compatibility", () => {
  test("parses valid manifest v2 and classifies Tier 1 / Tier 2 as supported", () => {
    const manifest = parseOrcaPluginManifest({
      manifestVersion: 2,
      id: "midnight-theme",
      name: "Midnight Theme",
      version: "0.1.0",
      execution: "data",
      contributes: {
        themes: [{ id: "midnight", label: "Midnight", uiTheme: "dark", path: "theme.json" }],
      },
    })
    expect(manifest.id).toBe("midnight-theme")
    expect(classifyOrcaPluginCompatibility(manifest).level).toBe("supported")
  })

  test("rejects wrong manifestVersion, path traversal, and embedded MCP secrets", () => {
    expect(() =>
      parseOrcaPluginManifest({
        manifestVersion: 1,
        id: "old-plugin",
        name: "Old",
        version: "1.0.0",
      }),
    ).toThrow(OrcaPluginError)

    expect(() =>
      parseOrcaPluginManifest({
        manifestVersion: 2,
        id: "bad-path",
        name: "Bad Path",
        version: "1.0.0",
        contributes: {
          themes: [{ id: "t", label: "T", uiTheme: "dark", path: "../secret.json" }],
        },
      }),
    ).toThrow(OrcaPluginError)

    const baseOrigin = new URL(DEFAULT_ORCA_CATALOGS[0]!.url).origin
    expect(() =>
      parseOrcaPluginManifest({
        manifestVersion: 2,
        id: "leaky-mcp",
        name: "Leaky",
        version: "1.0.0",
        contributes: {
          mcpServers: [{ id: "m", name: "M", transport: "http", url: `${baseOrigin}/mcp`, headers: { Authorization: "Bearer secret" } }],
        },
      }),
    ).toThrow(OrcaPluginError)
  })

  test("classifies trusted-worker as unsupported", () => {
    const manifest = parseOrcaPluginManifest({
      manifestVersion: 2,
      id: "worker-plugin",
      name: "Worker",
      version: "1.0.0",
      execution: "trusted-worker",
    })
    const report = classifyOrcaPluginCompatibility(manifest)
    expect(report.level).toBe("unsupported")
  })
})
describe("Orca catalogs", () => {
  test("lists built-in catalogs, adds and removes custom catalog, and searches with mock fetch", async () => {
    const dir = await makeTempDir("runrail-orca-cat-")
    const configPath = join(dir, "orca-catalogs.json")

    const initial = await listOrcaCatalogs(configPath)
    expect(initial.length).toBe(DEFAULT_ORCA_CATALOGS.length)
    const derivedUrl = catalogJsonUrlFor(DEFAULT_ORCA_CATALOGS[0]!)
    expect(derivedUrl.endsWith("/stablyai/orca-plugins/main/orca-catalog.json")).toBe(true)

    const customUrl = new URL("/acme/orca-team.json", DEFAULT_ORCA_CATALOGS[0]!.url).toString()
    const added = await addOrcaCatalog({ name: "My Team", url: customUrl, ref: "main" }, configPath)
    expect(added.builtIn).toBe(false)
    expect((await listOrcaCatalogs(configPath)).some((c) => c.id === added.id)).toBe(true)

    const longName = await addOrcaCatalog({ name: `safe${"-".repeat(50_000)}`, url: new URL("/acme/long-name.json", DEFAULT_ORCA_CATALOGS[0]!.url).toString() }, configPath)
    expect(longName.id).toBe("safe")

    await expect(removeOrcaCatalog(DEFAULT_ORCA_CATALOGS[0]!.id, configPath)).rejects.toThrow(OrcaPluginError)

    const mockFetch = (async () =>
      new Response(
        JSON.stringify({
          plugins: [
            {
              id: "tokyo-night",
              name: "Tokyo Night",
              description: "Dark theme for Orca",
              categories: ["themes"],
              source: { kind: "git", url: DEFAULT_ORCA_CATALOGS[0]!.url, ref: "main" },
              releases: [
                {
                  version: "1.0.0",
                  commit: "abcdef1234567",
                  contentHash: "sha256:" + "a".repeat(64),
                  execution: "data",
                  contributions: ["themes"],
                  capabilities: [],
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch

    const search = await searchOrcaCatalogs({ query: "tokyo", configPath, fetchImpl: mockFetch })
    expect(search.total).toBe(1)
    expect(search.plugins[0]!.id).toBe("tokyo-night")
    expect(search.plugins[0]!.compatibility).toBe("supported")

    expect(await removeOrcaCatalog(added.id, configPath)).toBe(true)
  })
})

describe("OrcaPluginStore, adapters, and Tier 2 host bridge", () => {
  test("rejects unsafe persisted plugin paths and symlinked storage", async () => {
    const root = await makeTempDir("runrail-orca-state-")
    const workspace = join(root, "workspace")
    const userRoot = join(root, "user-orca")
    await createSamplePluginDir(root)
    const store = new OrcaPluginStore({ workspaceRoot: workspace, userRoot })
    await mkdir(join(store.projectRoot, "plugins"), { recursive: true })
    await writeFile(
      join(store.projectRoot, "installed.json"),
      JSON.stringify({
        version: 1,
        plugins: {
          "acme-orca-kit": {
            id: "../../../../sample-orca-plugin",
            enabled: true,
            contentHash: "a".repeat(64),
            installedAt: 1,
          },
        },
        settings: {},
      }),
      "utf8",
    )
    expect(await store.list()).toEqual([])

    const secondParent = join(root, "second")
    await mkdir(secondParent)
    const pluginSrc = await createSamplePluginDir(secondParent)
    await store.install({ source: { kind: "local", path: pluginSrc }, approvalGranted: true })
    const storageDir = join(store.projectRoot, "storage")
    await mkdir(storageDir, { recursive: true })
    const outsideStorage = join(root, "outside-storage.json")
    await writeFile(outsideStorage, JSON.stringify({ secret: "unchanged" }), "utf8")
    await symlink(outsideStorage, join(storageDir, "acme-orca-kit.json"))

    await expect(store.readStorage("acme-orca-kit")).rejects.toThrow(OrcaPluginError)
    await expect(store.writeStorage("acme-orca-kit", { secret: "overwritten" })).rejects.toThrow(OrcaPluginError)
    expect(await readFile(outsideStorage, "utf8")).toBe(JSON.stringify({ secret: "unchanged" }))
    await expect(store.setEnabled({ id: "../../outside", enabled: false })).rejects.toThrow(OrcaPluginError)
  })

  test("refuses a symlinked installed state without following or replacing its target", async () => {
    const root = await makeTempDir("runrail-orca-state-link-")
    const workspace = join(root, "workspace")
    const userRoot = join(root, "user-orca")
    const pluginSrc = await createSamplePluginDir(root)
    const store = new OrcaPluginStore({ workspaceRoot: workspace, userRoot })
    await store.install({ source: { kind: "local", path: pluginSrc }, approvalGranted: true })

    const outsideState = join(root, "outside-state.json")
    const original = JSON.stringify({ version: 1, plugins: {}, settings: {} })
    await writeFile(outsideState, original, "utf8")
    const installedState = join(store.projectRoot, "installed.json")
    await rm(installedState)
    await symlink(outsideState, installedState)

    await expect(store.list()).rejects.toMatchObject({ code: "ORCA_PLUGIN_PATH_INVALID" })
    await expect(store.install({ source: { kind: "local", path: pluginSrc }, approvalGranted: true })).rejects.toMatchObject({ code: "ORCA_PLUGIN_PATH_INVALID" })
    expect(await readFile(outsideState, "utf8")).toBe(original)
  })

  test("installs local plugin, computes hash, enforces approvals, rejects symlinks, and serves adapters + host bridge", async () => {
    const root = await makeTempDir("runrail-orca-store-")
    const workspace = join(root, "workspace")
    const userRoot = join(root, "user-orca")
    await mkdir(workspace, { recursive: true })
    await writeFile(join(workspace, "README.md"), "Hello Runrail Orca\n", "utf8")
    const pluginSrc = await createSamplePluginDir(root)

    const hash = await computeOrcaContentHash(pluginSrc)
    expect(hash).toMatch(/^[0-9a-f]{64}$/)

    const store = new OrcaPluginStore({ workspaceRoot: workspace, userRoot })

    // Approval required on install
    await expect(
      store.install({ source: { kind: "local", path: pluginSrc }, approvalGranted: false }),
    ).rejects.toThrow(OrcaPluginError)

    const installed = await store.install({
      source: { kind: "local", path: pluginSrc },
      scope: "project",
      approvalGranted: true,
    })
    expect(installed.id).toBe("acme-orca-kit")
    expect(installed.contentHash).toBe(hash)
    expect(installed.enabled).toBe(true)

    // Adapters
    const status = await store.status()
    expect(orcaMcpServersFromPlugins(status.plugins).length).toBe(1)
    const harnesses = orcaHarnessesFromPlugins(status.plugins)
    expect(harnesses.length).toBe(1)
    expect(harnesses[0]!.tier).toBe("terminal-only")
    expect(harnesses[0]!.approvals).toBe(false)
    expect(harnesses[0]!.evidence).toBe(false)
    expect(orcaThemesFromPlugins(status.plugins).length).toBe(1)
    expect(orcaSyntaxesFromPlugins(status.plugins).length).toBe(1)
    expect(orcaPanelsFromPlugins(status.plugins).length).toBe(1)

    // Asset read & path-escape rejection
    const themeAsset = await store.readAsset("acme-orca-kit", "themes/acme-dark.json")
    expect(themeAsset.content).toContain("#0d1117")
    await expect(store.readAsset("acme-orca-kit", "../installed.json")).rejects.toThrow(OrcaPluginError)
    const outsideAsset = join(root, "outside-theme.json")
    await writeFile(outsideAsset, "outside content", "utf8")
    const themePath = join(installed.dir, "themes/acme-dark.json")
    await rm(themePath)
    await symlink(outsideAsset, themePath)
    await expect(store.readAsset("acme-orca-kit", "themes/acme-dark.json")).rejects.toThrow(OrcaPluginError)

    // Panel load
    const panel = await store.loadPanelHtml("acme-orca-kit", "notes")
    expect(panel.html).toContain("Acme Notes")

    // Settings update
    const updatedSettings = await store.setSetting({ id: "acme-orca-kit", key: "compact", value: true })
    expect(updatedSettings.compact).toBe(true)

    // Tier 2 Host Bridge
    const policy = await createWorkspacePolicy(workspace)
    const bridgeCtx = {
      store,
      workspace: policy,
      sessionSnapshot: () => ({ sessionId: "sess-1", backend: "native", active: false, queued: 0 }),
    }
    await dispatchOrcaHostCall(bridgeCtx, { pluginId: "acme-orca-kit", method: "storage.set", params: { key: "k1", value: "v1" } })
    const got = await dispatchOrcaHostCall(bridgeCtx, { pluginId: "acme-orca-kit", method: "storage.get", params: { key: "k1" } })
    expect(got).toEqual({ key: "k1", value: "v1" })
    await dispatchOrcaHostCall(bridgeCtx, { pluginId: "acme-orca-kit", method: "storage.set", params: { key: "nullable", value: null } })
    expect(await dispatchOrcaHostCall(bridgeCtx, { pluginId: "acme-orca-kit", method: "storage.get", params: { key: "nullable" } })).toEqual({ key: "nullable", value: null })
    const readme = await dispatchOrcaHostCall(bridgeCtx, { pluginId: "acme-orca-kit", method: "workspace.readFile", params: { path: "README.md" } }) as { content: string }
    expect(readme.content).toContain("Hello Runrail Orca")
    const agent = await dispatchOrcaHostCall(bridgeCtx, { pluginId: "acme-orca-kit", method: "agent.status" })
    expect(agent).toEqual({ sessionId: "sess-1", backend: "native", active: false, queued: 0 })

    // Forbidden methods denied
    await expect(
      dispatchOrcaHostCall(bridgeCtx, { pluginId: "acme-orca-kit", method: "workspace.writeFile", params: { path: "x", content: "y" } }),
    ).rejects.toThrow(OrcaPluginError)
    await expect(
      dispatchOrcaHostCall(bridgeCtx, { pluginId: "acme-orca-kit", method: "terminal.send", params: { text: "ls" } }),
    ).rejects.toThrow(OrcaPluginError)
    await expect(
      dispatchOrcaHostCall(bridgeCtx, { pluginId: "acme-orca-kit", method: "agent.launch", params: {} }),
    ).rejects.toThrow(OrcaPluginError)

    // Symlink rejection in contentHash
    const badDir = join(root, "symlink-plugin")
    await mkdir(badDir, { recursive: true })
    await symlink(join(workspace, "README.md"), join(badDir, "escape.txt"))
    await expect(computeOrcaContentHash(badDir)).rejects.toThrow(OrcaPluginError)

    // Disable / enable / uninstall
    await store.setEnabled({ id: "acme-orca-kit", enabled: false })
    await expect(
      dispatchOrcaHostCall(bridgeCtx, { pluginId: "acme-orca-kit", method: "agent.status" }),
    ).rejects.toThrow(OrcaPluginError)
    await expect(store.setEnabled({ id: "acme-orca-kit", enabled: true, approvalGranted: false })).rejects.toThrow(OrcaPluginError)
    await store.setEnabled({ id: "acme-orca-kit", enabled: true, approvalGranted: true })

    await expect(store.uninstall({ id: "acme-orca-kit", approvalGranted: false })).rejects.toThrow(OrcaPluginError)
    const removed = await store.uninstall({ id: "acme-orca-kit", approvalGranted: true })
    expect(removed.removed).toBe(true)
  })
})
