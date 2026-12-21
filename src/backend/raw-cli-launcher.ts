/**
 * Opt-in generic terminal-only CLI launcher (P0).
 *
 * Launches interactive vendor CLIs (`amp`, `droid`, `cline`, `kiro`, `qwen`) or a
 * custom executable directly attached to the user's terminal (`stdio: inherit`).
 *
 * Security & honesty boundary:
 * - Requires explicit opt-in (`optInNoApprovalsNoEvidence: true`) on every launch.
 * - Reports `approvals: "none"` and `evidenceTier: "none"` — Runrail does NOT
 *   intercept approvals, capture transcripts, or record session evidence here.
 * - Refuses shell interpolation, control characters, NUL bytes, leading `-` on
 *   executables, and recursive re-entry.
 */

export type RawCliPresetId = "amp" | "droid" | "cline" | "kiro" | "qwen"

export interface RawCliPreset {
  readonly id: RawCliPresetId
  readonly label: string
  readonly command: string
  readonly defaultArgs: readonly string[]
  readonly executableEnv: string
  readonly approvals: "none"
  readonly evidenceTier: "none"
  readonly optInRequired: true
}

export const RAW_CLI_RECURSION_GUARD = "RUNRAIL_INTERNAL_RAW_CLI_PASSTHROUGH"

export const RAW_CLI_PRESETS: Readonly<Record<RawCliPresetId, RawCliPreset>> = Object.freeze({
  amp: Object.freeze({
    id: "amp",
    label: "Amp",
    command: "amp",
    defaultArgs: Object.freeze([]),
    executableEnv: "RUNRAIL_AMP_COMMAND",
    approvals: "none",
    evidenceTier: "none",
    optInRequired: true,
  }),
  droid: Object.freeze({
    id: "droid",
    label: "Droid",
    command: "droid",
    defaultArgs: Object.freeze([]),
    executableEnv: "RUNRAIL_DROID_COMMAND",
    approvals: "none",
    evidenceTier: "none",
    optInRequired: true,
  }),
  cline: Object.freeze({
    id: "cline",
    label: "Cline",
    command: "cline",
    defaultArgs: Object.freeze([]),
    executableEnv: "RUNRAIL_CLINE_COMMAND",
    approvals: "none",
    evidenceTier: "none",
    optInRequired: true,
  }),
  kiro: Object.freeze({
    id: "kiro",
    label: "Kiro",
    command: "kiro-cli",
    defaultArgs: Object.freeze([]),
    executableEnv: "RUNRAIL_KIRO_COMMAND",
    approvals: "none",
    evidenceTier: "none",
    optInRequired: true,
  }),
  qwen: Object.freeze({
    id: "qwen",
    label: "Qwen Code",
    command: "qwen",
    defaultArgs: Object.freeze([]),
    executableEnv: "RUNRAIL_QWEN_COMMAND",
    approvals: "none",
    evidenceTier: "none",
    optInRequired: true,
  }),
})

export type RawCliLauncherErrorCode =
  | "RAW_CLI_OPT_IN_REQUIRED"
  | "RAW_CLI_INVALID"
  | "RAW_CLI_RECURSION"

export class RawCliLauncherError extends Error {
  constructor(readonly code: RawCliLauncherErrorCode, message: string) {
    super(message)
    this.name = "RawCliLauncherError"
  }
}

export interface RawCliLaunchRequest {
  /** Named preset (`amp`, `droid`, `cline`, `kiro`, `qwen`) or raw executable path/name. */
  readonly target: string
  readonly args?: readonly string[]
  readonly cwd?: string
  /** Must be explicitly `true`; this tier runs without Runrail approvals or evidence capture. */
  readonly optInNoApprovalsNoEvidence: boolean
  readonly env?: Readonly<Record<string, string | undefined>>
}

export interface RawCliLaunchPlan {
  readonly preset?: RawCliPresetId
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly approvals: "none"
  readonly evidenceTier: "none"
}

export interface RawCliLaunchResult {
  readonly preset?: RawCliPresetId
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly exitCode: number
  readonly approvals: "none"
  readonly evidenceTier: "none"
}

export type RawCliSpawner = (plan: RawCliLaunchPlan) => Promise<number>

export function listRawCliPresets(): readonly RawCliPreset[] {
  return Object.freeze(Object.values(RAW_CLI_PRESETS))
}

export function isRawCliPresetId(value: string): value is RawCliPresetId {
  return Object.hasOwn(RAW_CLI_PRESETS, value)
}

export function parseRawCliPreset(value: string): RawCliPreset | undefined {
  return isRawCliPresetId(value) ? RAW_CLI_PRESETS[value] : undefined
}

export function resolveRawCliLaunch(request: RawCliLaunchRequest): RawCliLaunchPlan {
  if (request.optInNoApprovalsNoEvidence !== true) {
    throw new RawCliLauncherError(
      "RAW_CLI_OPT_IN_REQUIRED",
      "raw terminal CLI launcher requires explicit opt-in (--allow-no-approvals-no-evidence); this tier has no approvals and no evidence capture",
    )
  }
  const sourceEnv = request.env ?? process.env
  if (sourceEnv[RAW_CLI_RECURSION_GUARD] !== undefined) {
    throw new RawCliLauncherError("RAW_CLI_RECURSION", "recursive raw CLI passthrough launch refused")
  }
  const target = request.target
  if (typeof target !== "string" || target.length === 0 || target.length > 256 || /[\0-\x1f\x7f\s]/u.test(target) || target.startsWith("-")) {
    throw new RawCliLauncherError("RAW_CLI_INVALID", "target must be a preset id or executable path without spaces, control characters, or leading '-'")
  }
  const preset = parseRawCliPreset(target)
  const rawCommand = preset === undefined ? target : (sourceEnv[preset.executableEnv] ?? preset.command)
  if (typeof rawCommand !== "string" || rawCommand.length === 0 || rawCommand.length > 4_096 || /[\0-\x1f\x7f]/u.test(rawCommand) || rawCommand.startsWith("-")) {
    throw new RawCliLauncherError("RAW_CLI_INVALID", "resolved command is invalid")
  }
  const extraArgs = request.args ?? []
  if (!Array.isArray(extraArgs) || extraArgs.length > 128 || extraArgs.some((arg) => typeof arg !== "string" || arg.length > 4_096 || arg.includes("\0"))) {
    throw new RawCliLauncherError("RAW_CLI_INVALID", "arguments must be at most 128 strings without NUL bytes")
  }
  const cwd = request.cwd ?? process.cwd()
  if (typeof cwd !== "string" || cwd.length === 0 || cwd.length > 4_096 || /[\0-\x1f\x7f]/u.test(cwd)) {
    throw new RawCliLauncherError("RAW_CLI_INVALID", "working directory is invalid")
  }
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value === "string") env[key] = value
  }
  env[RAW_CLI_RECURSION_GUARD] = "1"
  const args = Object.freeze([...(preset?.defaultArgs ?? []), ...extraArgs])
  return Object.freeze({
    ...(preset === undefined ? {} : { preset: preset.id }),
    command: rawCommand,
    args,
    cwd,
    env: Object.freeze(env),
    approvals: "none",
    evidenceTier: "none",
  })
}

async function defaultSpawn(plan: RawCliLaunchPlan): Promise<number> {
  const child = Bun.spawn([plan.command, ...plan.args], {
    cwd: plan.cwd,
    env: { ...plan.env },
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  })
  return child.exited
}

export async function launchRawCli(
  request: RawCliLaunchRequest,
  spawn: RawCliSpawner = defaultSpawn,
): Promise<RawCliLaunchResult> {
  const plan = resolveRawCliLaunch(request)
  const exitCode = await spawn(plan)
  return Object.freeze({
    ...(plan.preset === undefined ? {} : { preset: plan.preset }),
    command: plan.command,
    args: plan.args,
    cwd: plan.cwd,
    exitCode,
    approvals: "none",
    evidenceTier: "none",
  })
}
