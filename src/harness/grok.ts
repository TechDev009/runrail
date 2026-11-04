import { AcpAgentBackend, type AcpAgentBackendOptions, type AcpProcessSettings } from "../backend/acp-agent.ts"
import { RUNRAIL_VERSION } from "../version.ts"
import { createJsonlHarnessAdapter } from "./jsonl-adapter.ts"
import type { HarnessAdapter, HarnessDescriptor, HarnessFeature } from "./types.ts"

/**
 * xAI's Grok Build through its own Agent Client Protocol mode (`grok agent stdio`). Runrail starts
 * the unmodified `grok` binary with the Grok sign-in it already has, asks it to use that sign-in
 * with its advertised `grok.com` method, and never reads its credential files or opens its sign-in.
 */
export interface GrokHarnessOptions extends Omit<AcpAgentBackendOptions, "name" | "label" | "command" | "settingArgs" | "routeEnv" | "authenticate" | "enforcedPermissionModes"> {
  readonly command?: string
}

export const GROK_HARNESS_DESCRIPTOR: HarnessDescriptor = Object.freeze({
  id: "grok",
  name: "Grok Build",
  version: RUNRAIL_VERSION,
  runtimeVersion: "caller-installed",
  protocolVersion: "acp.v1",
  kind: "grok",
  classification: "adapter",
  firstParty: true,
  authModes: Object.freeze(["subscription"] as const),
  defaultAuthMode: "subscription",
  controls: Object.freeze(["follow-up", "cancel", "interrupt", "approve", "reject", "resume", "model", "inspect", "close"] as const),
  events: Object.freeze(["lifecycle", "turn", "assistant", "tool", "approval", "cancellation", "failure"] as const),
  features: Object.freeze(["sessions", "streaming", "tools", "approvals", "reload", "verification", "repair"] as HarnessFeature[]),
  capabilities: Object.freeze(["sessions", "streaming", "persistent", "tools", "approvals", "resume", "models", "reload"]),
})

const GROK_ENFORCED_PERMISSION_MODES = Object.freeze(["bypass"] as const)

export function createGrokHarnessAdapter(options: GrokHarnessOptions = {}): HarnessAdapter {
  return createJsonlHarnessAdapter(GROK_HARNESS_DESCRIPTOR, () => createGrokHarness(options))
}

export function createGrokHarness(options: GrokHarnessOptions = {}): AcpAgentBackend {
  return new AcpAgentBackend({
    ...options,
    name: "grok",
    label: "Grok Build",
    command: options.command ?? "grok",
    // The model and effort are options of `grok agent`, so the subcommand that follows them is added last.
    args: options.args ?? ["agent"],
    capabilities: options.capabilities ?? GROK_HARNESS_DESCRIPTOR.capabilities,
    authenticate: async () => ({ methodId: "grok.com" }),
    // Grok Build decides its own permissions from its config and never sends a permission request over ACP, so only full access is honest.
    enforcedPermissionModes: GROK_ENFORCED_PERMISSION_MODES,
    settingArgs: grokSettingArguments,
  })
}

/** The model and effort as `grok agent` flags, then the subcommand that runs it over stdio. */
export function grokSettingArguments(settings: AcpProcessSettings): readonly string[] {
  return Object.freeze([...(settings.model === undefined ? [] : ["--model", settings.model]), ...(settings.effort === undefined ? [] : ["--reasoning-effort", settings.effort]), "stdio"])
}
