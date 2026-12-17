import type { NativeTool } from "@nifrajs/coding-agent"
import { CODE_MODE_LIMITS, runCodeMode } from "../codemode/runner.ts"
import { CODE_MODE_SDK_DTS, type CodeModeHostHandlers } from "../codemode/sdk.ts"
import type { WorkspacePolicy } from "../workspace/policy.ts"

export interface CodeModeToolOptions {
  readonly handlers?: CodeModeHostHandlers
}

export function createCodeModeTool(policy: WorkspacePolicy, options: CodeModeToolOptions = {}): NativeTool {
  return {
    name: "code_mode",
    description:
      "Run a short TypeScript orchestration script in an isolated, capability-scoped engine sandbox (max 5s, 128MB RSS, 64 RPC calls, no raw fs/net/env). " +
      "Mutating calls (buffers.proposePatch, worktree.proposeCommand) emit proposals for approval and never execute directly.\n\n" +
      CODE_MODE_SDK_DTS,
    capabilities: ["codemode.exec"],
    requiresApproval: false,
    execute: async (input, context) => {
      const parsed = parseCodeModeInput(input)
      return runCodeMode({
        script: parsed.script,
        policy,
        handlers: options.handlers,
        timeoutMs: parsed.timeoutMs,
        signal: context.signal,
      })
    },
  }
}

function parseCodeModeInput(input: unknown): { readonly script: string; readonly timeoutMs?: number } {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("code_mode input must be an object")
  }
  const value = input as { script?: unknown; timeoutMs?: unknown }
  if (typeof value.script !== "string" || value.script.trim().length === 0) {
    throw new TypeError("code_mode script must be a non-empty string")
  }
  let timeoutMs: number | undefined
  if (value.timeoutMs !== undefined) {
    if (
      typeof value.timeoutMs !== "number" ||
      !Number.isSafeInteger(value.timeoutMs) ||
      value.timeoutMs < 50 ||
      value.timeoutMs > CODE_MODE_LIMITS.TIMEOUT_MS
    ) {
      throw new RangeError(`timeoutMs must be between 50 and ${CODE_MODE_LIMITS.TIMEOUT_MS}`)
    }
    timeoutMs = value.timeoutMs
  }
  return { script: value.script, timeoutMs }
}
