import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  addSkillCatalog,
  installSkillPack,
  listSkillCatalogs,
  removeSkillCatalog,
  searchSkillCatalogs,
  SkillCatalogError,
  SkillInstallError,
  skillCatalogJsonUrlFor,
  uninstallSkillPack,
} from "../../src/skills/index.ts"
import { DEFAULT_MCP_REGISTRY_URL } from "../../src/mcp/index.ts"

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("Skills Marketplace", () => {
  test("manages custom catalogs and searches skills", async () => {
    const configPath = join(await makeTempDir("runrail-skill-cat-"), "skill-catalogs.json")

    await expect(addSkillCatalog({ url: "not-a-url" }, configPath)).rejects.toThrow(SkillCatalogError)

    const added = await addSkillCatalog({ url: DEFAULT_MCP_REGISTRY_URL, name: "Awesome Skills", ref: "main" }, configPath)
    expect(added.name).toBe("Awesome Skills")

    const listed = await listSkillCatalogs(configPath)
    expect(listed).toHaveLength(1)

    const mockFetch = async () =>
      new Response(
        JSON.stringify({
          skills: [
            {
              id: "refactor-helper",
              name: "Refactor Helper",
              description: "Safe multi-file refactoring guidelines",
              tags: ["refactor", "typescript"],
              hasScripts: true,
              source: { kind: "git", path: "skills/refactor-helper" },
            },
            {
              id: "sql-audit",
              name: "SQL Audit",
              description: "Query plan and index checks",
              tags: ["database"],
              source: { kind: "git", path: "skills/sql-audit" },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )

    const search = await searchSkillCatalogs({ query: "refactor", configPath, fetchImpl: mockFetch as unknown as typeof fetch })
    expect(search.total).toBe(1)
    expect(search.skills[0]?.id).toBe("refactor-helper")
    expect(search.skills[0]?.hasScripts).toBe(true)

    expect(await removeSkillCatalog(added.id, configPath)).toBe(true)
    expect(await listSkillCatalogs(configPath)).toHaveLength(0)
  })

  test("normalizes catalog URLs with long trailing slash runs", () => {
    const source = { id: "catalog", name: "Catalog", url: `https://example.com/skills${"/".repeat(50_000)}`, ref: "main", builtIn: false as const }
    expect(skillCatalogJsonUrlFor(source)).toBe("https://example.com/skills/catalog.json")
  })

  test("installs local skill pack, computes hash, flags scripts, and uninstalls cleanly", async () => {
    const workspaceRoot = await makeTempDir("runrail-skill-ws-")
    const userRoot = await makeTempDir("runrail-skill-user-")
    const srcDir = await makeTempDir("runrail-skill-src-")

    await writeFile(join(srcDir, "SKILL.md"), "---\nname: Demo Skill\ndescription: A demo\n---\n# Demo\n", "utf8")
    await mkdir(join(srcDir, "scripts"), { recursive: true })
    await writeFile(join(srcDir, "scripts", "check.sh"), "#!/bin/sh\necho ok\n", "utf8")

    await expect(
      installSkillPack({
        id: "demo-skill",
        source: { kind: "local", path: srcDir },
        workspaceRoot,
        userRoot,
        approvalGranted: false,
      }),
    ).rejects.toThrow(SkillInstallError)

    const installed = await installSkillPack({
      id: "demo-skill",
      source: { kind: "local", path: srcDir },
      workspaceRoot,
      userRoot,
      scope: "project",
      approvalGranted: true,
    })

    expect(installed.id).toBe("demo-skill")
    expect(installed.fileCount).toBe(2)
    expect(installed.hasScripts).toBe(true)
    expect(installed.contentHash).toMatch(/^[0-9a-f]{64}$/)

    const removed = await uninstallSkillPack({
      id: "demo-skill",
      workspaceRoot,
      userRoot,
      scope: "project",
      approvalGranted: true,
    })
    expect(removed.removed).toBe(true)
  })

  test("rejects symlinks and path traversal IDs during skill install", async () => {
    const workspaceRoot = await makeTempDir("runrail-skill-ws2-")
    const srcDir = await makeTempDir("runrail-skill-sym-")
    await writeFile(join(srcDir, "SKILL.md"), "# Sym\n", "utf8")
    await symlink("/etc/hosts", join(srcDir, "leak.txt"))

    await expect(
      installSkillPack({
        id: "sym-skill",
        source: { kind: "local", path: srcDir },
        workspaceRoot,
        approvalGranted: true,
      }),
    ).rejects.toThrow(SkillInstallError)

    await expect(
      installSkillPack({
        id: "../escape",
        source: { kind: "local", path: srcDir },
        workspaceRoot,
        approvalGranted: true,
      }),
    ).rejects.toThrow(SkillInstallError)
  })
})
