import { createHash } from "node:crypto"
import {
  type AgentBackend,
  type AgentEvent,
  type AgentError,
} from "@nifrajs/agent-protocol"
import { verificationFingerprint } from "../repair/controller.ts"
import type { ModelCapability, ModelCatalog, ModelDescriptor, ModelQuality, ModelSelection, ThinkingLevel } from "../model/catalog.ts"
import type { ProviderDiscoveryOptions, ProviderModelOptions } from "../providers/types.ts"
import { FileCredentialVault, KeychainCredentialVault, MemoryCredentialVault, VaultCredentialBroker, credentialRefreshersFor, defaultSignInFlows, osKeychainReachable, type CredentialVault, type SignInFlow } from "../auth/index.ts"
import { getCustomProviderPreset, getProviderPreset, isProviderFamilyId } from "../providers/presets.ts"
import { timed } from "../startup-timings.ts"
import type { CliCredentialVault, RunrailEvent, RunrailRunResult, RunrailTerminalStatus, VerificationName } from "../cli.ts"

export function verificationView(
  event: Extract<AgentEvent, { readonly type: "verification.completed" }>,
): RunrailRunResult["verification"] {
  return {
    name: asVerificationName(event.name),
    ok: event.ok,
    status: verificationStatus(event.report),
  }
}

export function verificationStatus(report: unknown): number | null {
  if (!isRecord(report)) return null
  return report.status === null || typeof report.status === "number" ? report.status : null
}

export function verificationTimedOut(report: unknown): boolean {
  return isRecord(report) && typeof report.error === "string" && report.error.includes("timed out")
}

export function verificationTimedOutReason(reason: string): boolean {
  return /\btimed out(?: after \d+ms)?\b/i.test(reason)
}

export function failureFingerprint(
  event: Extract<AgentEvent, { readonly type: "verification.completed" }>,
): string {
  const report = isRecord(event.report) ? event.report : {}
  return verificationFingerprint({
    name: asVerificationName(event.name),
    ok: event.ok,
    status: verificationStatus(report),
    ...(typeof report.error === "string" ? { error: report.error } : {}),
    ...(Object.hasOwn(report, "report") ? { report: report.report } : {}),
  })
}

export function asVerificationName(value: string): VerificationName {
  if (value === "check" || value === "assure" || value === "test") return value
  throw new Error(`unknown verification gate: ${value}`)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function digestEvents(events: readonly RunrailEvent[]): string {
  const normalized = events.map(({ seq: _seq, ...event }) => event)
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex")
}

export const UNANSWERED_APPROVAL = "runrail run cannot answer approvals; choose what the tool may do with --harness-permission-mode"

export function terminalForError(error: AgentError): RunrailTerminalStatus {
  if (error.code.includes("CANCEL")) return "cancelled"
  if (error.code.includes("TIMEOUT")) return "timed_out"
  if (error.code.includes("APPROVAL") || error.code.includes("DENIED")) return "denied"
  return "unrecoverable"
}

export function terminalEvent(status: RunrailTerminalStatus): string {
  return status === "cancelled" ? "session.stopped" : "session.failed"
}

export function asAgentError(error: unknown): AgentError {
  return {
    code: error instanceof Error && "code" in error ? String((error as { code: unknown }).code) : "RUNRAIL_RUN_FAILED",
    message: error instanceof Error ? error.message : String(error),
  }
}


export function localMinute(ms: number): string {
  const at = new Date(ms)
  const two = (value: number): string => String(value).padStart(2, "0")
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`
}

/**
 * A Claude Code run on its usual route, without the SDK, offers to download it when `ask` and a
 * person is at the terminal, else says what it cannot do and how to fix that.
 */

export function boundedText(value: string, name: string, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) throw new Error(`${name} is invalid`)
  return value
}

export function parseModelCapability(value: string): ModelCapability {
  if (value === "streaming" || value === "tools" || value === "multimodal" || value === "reasoning") return value
  throw new Error("invalid model capability")
}

export function parseBoundedNumber(value: string, name: string, min: number, max: number): number {
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) throw new Error(`${name} must be a number`)
  const parsed = Number.parseFloat(value)
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) throw new Error(`${name} must be between ${min} and ${max}`)
  return parsed
}
export function parseBoundedInteger(value: string, name: string, min: number, max: number): number {
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be an integer`)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new Error(`${name} must be between ${min} and ${max}`)
  return parsed
}
export function defaultCredentialEnvironment(provider: ProviderModelOptions["provider"]): string {
  if (provider === "openai-compatible") return "OPENAI_COMPATIBLE_API_KEY"
  const environment = getProviderPreset(provider)?.environment
  if (environment === undefined) throw new Error("--provider-credential-env is required for this provider")
  return environment
}

/** A provider family (`openai`, `anthropic`, ...) or a preset id from the connection table (`openrouter`, `deepseek`, ...). */
export function parseCliProvider(value: string): ProviderModelOptions["provider"] {
  if (!isProviderFamilyId(value) && getProviderPreset(value) === undefined && getCustomProviderPreset(value) === undefined) throw new Error("invalid provider")
  return value
}

export interface CliAccountStorage {
  readonly accountsDir: string
  readonly vault: CredentialVault | undefined
  /** Which store `vault` is, which `auth doctor` names. */
  readonly store: CliCredentialVault
}
