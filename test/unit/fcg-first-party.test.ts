import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  FCG_MCP_READ_ONLY,
  FCG_OFF_HINT,
  fcgApplies,
  fcgMcpServer,
  fcgNotice,
  fcgSettingFromEnvironment,
} from "../../src/fcg.ts"

const tempDirs: string[] = []

function makeFakeFcgBin(): { dir: string; bin: string } {
  const dir = mkdtempSync(join(tmpdir(), "runrail-fcg-test-"))
  tempDirs.push(dir)
  const bin = join(dir, "fcg")
  writeFileSync(bin, "#!/bin/sh\nexit 0\n", "utf8")
  chmodSync(bin, 0o755)
  return { dir, bin }
}

afterEach(() => {
  delete process.env.RUNRAIL_FCG
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("fcg first-party MCP integration", () => {
  test("parses RUNRAIL_FCG environment setting", () => {
    expect(fcgSettingFromEnvironment(undefined)).toBeUndefined()
    expect(fcgSettingFromEnvironment("")).toBeUndefined()
    expect(fcgSettingFromEnvironment("off")).toBe(false)
    expect(fcgSettingFromEnvironment("FALSE")).toBe(false)
    expect(fcgSettingFromEnvironment("0")).toBe(false)
    expect(fcgSettingFromEnvironment("on")).toBe(true)
    expect(fcgSettingFromEnvironment("true")).toBe(true)
    expect(fcgSettingFromEnvironment("1")).toBe(true)
  })

  test("applies by default and honors explicit option and env overrides", () => {
    expect(fcgApplies(undefined)).toBe(true)
    expect(fcgApplies(false)).toBe(false)
    expect(fcgApplies(true)).toBe(true)
    process.env.RUNRAIL_FCG = "off"
    expect(fcgApplies(undefined)).toBe(false)
    expect(fcgApplies(true)).toBe(true)
  })

  test("returns read-only fcg mcp server when enabled and binary is available", () => {
    const { dir, bin } = makeFakeFcgBin()
    const server = fcgMcpServer("/repo", undefined, [], { PATH: dir })
    expect(server).toBeDefined()
    expect(server?.name).toBe("fcg")
    expect(server?.transport).toBe("stdio")
    if (server?.transport === "stdio") {
      expect(server.command).toBe(bin)
      expect(server.args).toEqual(["mcp", "--allow-analysis", "/repo"])
    } else {
      throw new Error("expected stdio transport")
    }
    expect(server?.enabled).toBe(true)
    expect(server?.readOnlyTools).toEqual(FCG_MCP_READ_ONLY)
  })

  test("returns undefined when disabled via option or RUNRAIL_FCG=off", () => {
    const { dir } = makeFakeFcgBin()
    expect(fcgMcpServer("/repo", false, [], { PATH: dir })).toBeUndefined()
    process.env.RUNRAIL_FCG = "off"
    expect(fcgMcpServer("/repo", undefined, [], { PATH: dir })).toBeUndefined()
  })

  test("returns undefined when user configures their own fcg server", () => {
    const { dir } = makeFakeFcgBin()
    const custom = {
      transport: "stdio" as const,
      name: "fcg",
      command: "/custom/fcg",
      args: ["mcp"],
      env: [],
      enabled: true,
    }
    expect(fcgMcpServer("/repo", true, [custom], { PATH: dir })).toBeUndefined()
  })

  test("returns undefined when fcg binary is not installed", () => {
    const emptyDir = mkdtempSync(join(tmpdir(), "runrail-fcg-empty-"))
    tempDirs.push(emptyDir)
    expect(fcgMcpServer("/repo", true, [], { PATH: emptyDir })).toBeUndefined()
  })

  test("formats terminal notice only when fcg is active", () => {
    expect(fcgNotice({ mcp: false, codeMode: false })).toBeUndefined()
    const notice = fcgNotice({ mcp: true, codeMode: true })
    expect(notice).toContain("`fcg mcp` tools")
    expect(notice).toContain("Code-Mode FCG/LSP handlers")
    expect(notice).toContain(FCG_OFF_HINT)
  })
})
