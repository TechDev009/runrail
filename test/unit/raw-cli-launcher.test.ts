import { describe, expect, test } from "bun:test"
import {
  RAW_CLI_RECURSION_GUARD,
  RawCliLauncherError,
  launchRawCli,
  listRawCliPresets,
  parseRawCliPreset,
  resolveRawCliLaunch,
} from "../../src/backend/raw-cli-launcher.ts"

describe("raw-cli launcher (P0)", () => {
  test("lists all expected terminal-only presets with honest no-approvals/no-evidence metadata", () => {
    const ids = listRawCliPresets().map((preset) => preset.id)
    expect(ids).toEqual(["amp", "droid", "cline", "kiro", "qwen"])
    for (const preset of listRawCliPresets()) {
      expect(preset.approvals).toBe("none")
      expect(preset.evidenceTier).toBe("none")
      expect(preset.optInRequired).toBe(true)
    }
    expect(parseRawCliPreset("kiro")?.command).toBe("kiro-cli")
    expect(parseRawCliPreset("unknown")).toBeUndefined()
  })

  test("refuses launch unless explicit opt-in is passed", () => {
    expect(() =>
      resolveRawCliLaunch({
        target: "amp",
        optInNoApprovalsNoEvidence: false,
      }),
    ).toThrow(RawCliLauncherError)
  })

  test("refuses recursive launch when recursion guard is set", () => {
    expect(() =>
      resolveRawCliLaunch({
        target: "amp",
        optInNoApprovalsNoEvidence: true,
        env: { [RAW_CLI_RECURSION_GUARD]: "1" },
      }),
    ).toThrow(/recursive/i)
  })

  test("rejects leading dash, whitespace, control characters, and NUL bytes", () => {
    expect(() => resolveRawCliLaunch({ target: "-evil", optInNoApprovalsNoEvidence: true, env: {} })).toThrow(RawCliLauncherError)
    expect(() => resolveRawCliLaunch({ target: "bad cmd", optInNoApprovalsNoEvidence: true, env: {} })).toThrow(RawCliLauncherError)
    expect(() => resolveRawCliLaunch({ target: "amp", args: ["ok\0bad"], optInNoApprovalsNoEvidence: true, env: {} })).toThrow(RawCliLauncherError)
    expect(() => resolveRawCliLaunch({ target: "amp", cwd: "/tmp/bad\npath", optInNoApprovalsNoEvidence: true, env: {} })).toThrow(RawCliLauncherError)
  })

  test("resolves preset env override and launches with injectable spawner", async () => {
    let seenCommand = ""
    let seenArgs: readonly string[] = []
    let seenGuard = ""
    const result = await launchRawCli(
      {
        target: "qwen",
        args: ["--model", "coder"],
        cwd: "/tmp",
        optInNoApprovalsNoEvidence: true,
        env: { RUNRAIL_QWEN_COMMAND: "/custom/qwen", KEEP_ME: "yes" },
      },
      async (plan) => {
        seenCommand = plan.command
        seenArgs = plan.args
        seenGuard = plan.env[RAW_CLI_RECURSION_GUARD] ?? ""
        return 0
      },
    )
    expect(seenCommand).toBe("/custom/qwen")
    expect(seenArgs).toEqual(["--model", "coder"])
    expect(seenGuard).toBe("1")
    expect(result.preset).toBe("qwen")
    expect(result.exitCode).toBe(0)
    expect(result.approvals).toBe("none")
    expect(result.evidenceTier).toBe("none")
  })
})
