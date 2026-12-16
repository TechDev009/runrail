import type { WorkspacePolicy } from "../workspace/policy.ts"

export interface CodeModeFcgFindResult {
  readonly symbol: string
  readonly kind: string
  readonly path: string
  readonly line: number
  readonly column?: number
}

export interface CodeModeFcgImpactResult {
  readonly symbol: string
  readonly callers: readonly { readonly symbol: string; readonly path: string; readonly line: number }[]
  readonly totalCallers: number
}

export interface CodeModeBufferSummary {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly path?: string
  readonly tokens?: number
}

export interface CodeModePatchProposal {
  readonly kind: "patch"
  readonly path: string
  readonly content: string
  readonly rationale: string
  readonly requiresApproval: true
}

export interface CodeModeCommandProposal {
  readonly kind: "command"
  readonly program: string
  readonly args: readonly string[]
  readonly rationale: string
  readonly requiresApproval: true
}

export type CodeModeProposal = CodeModePatchProposal | CodeModeCommandProposal

export interface CodeModeSDK {
  readonly fcg: {
    find(query: string, options?: { readonly kind?: string; readonly limit?: number }): Promise<readonly CodeModeFcgFindResult[]>
    impact(symbol: string, options?: { readonly includeTests?: boolean; readonly maxHops?: number }): Promise<CodeModeFcgImpactResult>
    slice(path: string, startLine: number, endLine: number): Promise<string>
    trace(fromSymbol: string, toSymbol: string, options?: { readonly maxDepth?: number }): Promise<readonly string[]>
    affected(ref?: string): Promise<readonly string[]>
  }
  readonly buffers: {
    list(): Promise<readonly CodeModeBufferSummary[]>
    read(id: string): Promise<string>
    proposePatch(path: string, content: string, rationale: string): Promise<{ readonly queued: true; readonly proposalIndex: number }>
  }
  readonly tests: {
    runAffected(options?: { readonly ref?: string }): Promise<{ readonly ok: boolean; readonly summary: string; readonly failedFiles?: readonly string[] }>
  }
  readonly preview: {
    snapshot(): Promise<{ readonly url?: string; readonly title?: string; readonly consoleErrorCount: number; readonly networkErrorCount: number }>
  }
  readonly worktree: {
    proposeCommand(program: string, args: readonly string[], rationale: string): Promise<{ readonly queued: true; readonly proposalIndex: number }>
  }
}

export interface CodeModeHostHandlers {
  readonly fcgFind?: (query: string, options?: { readonly kind?: string; readonly limit?: number }) => Promise<readonly CodeModeFcgFindResult[]>
  readonly fcgImpact?: (symbol: string, options?: { readonly includeTests?: boolean; readonly maxHops?: number }) => Promise<CodeModeFcgImpactResult>
  readonly fcgSlice?: (path: string, startLine: number, endLine: number) => Promise<string>
  readonly fcgTrace?: (fromSymbol: string, toSymbol: string, options?: { readonly maxDepth?: number }) => Promise<readonly string[]>
  readonly fcgAffected?: (ref?: string) => Promise<readonly string[]>
  readonly buffersList?: () => Promise<readonly CodeModeBufferSummary[]>
  readonly buffersRead?: (id: string) => Promise<string>
  readonly testsRunAffected?: (options?: { readonly ref?: string }) => Promise<{ readonly ok: boolean; readonly summary: string; readonly failedFiles?: readonly string[] }>
  readonly previewSnapshot?: () => Promise<{ readonly url?: string; readonly title?: string; readonly consoleErrorCount: number; readonly networkErrorCount: number }>
}

/**
 * TypeScript declarations injected into agent prompts when Code-Mode is available.
 */
export const CODE_MODE_SDK_DTS = `declare const sdk: {
  fcg: {
    find(query: string, options?: { kind?: string; limit?: number }): Promise<Array<{ symbol: string; kind: string; path: string; line: number; column?: number }>>;
    impact(symbol: string, options?: { includeTests?: boolean; maxHops?: number }): Promise<{ symbol: string; callers: Array<{ symbol: string; path: string; line: number }>; totalCallers: number }>;
    slice(path: string, startLine: number, endLine: number): Promise<string>;
    trace(fromSymbol: string, toSymbol: string, options?: { maxDepth?: number }): Promise<string[]>;
    affected(ref?: string): Promise<string[]>;
  };
  buffers: {
    list(): Promise<Array<{ id: string; kind: string; label: string; path?: string; tokens?: number }>>;
    read(id: string): Promise<string>;
    proposePatch(path: string, content: string, rationale: string): Promise<{ queued: true; proposalIndex: number }>;
  };
  tests: {
    runAffected(options?: { ref?: string }): Promise<{ ok: boolean; summary: string; failedFiles?: string[] }>;
  };
  preview: {
    snapshot(): Promise<{ url?: string; title?: string; consoleErrorCount: number; networkErrorCount: number }>;
  };
  worktree: {
    proposeCommand(program: string, args: string[], rationale: string): Promise<{ queued: true; proposalIndex: number }>;
  };
};`

export async function dispatchCodeModeRpc(
  method: string,
  params: readonly unknown[],
  policy: WorkspacePolicy,
  handlers: CodeModeHostHandlers,
  proposals: CodeModeProposal[],
): Promise<unknown> {
  switch (method) {
    case "fcg.find": {
      const query = requireString(params[0], "query", 512)
      const opts = isRecord(params[1]) ? { kind: optionalString(params[1].kind, 64), limit: optionalInt(params[1].limit, 1, 200) } : undefined
      return handlers.fcgFind ? handlers.fcgFind(query, opts) : []
    }
    case "fcg.impact": {
      const symbol = requireString(params[0], "symbol", 512)
      const opts = isRecord(params[1])
        ? {
            includeTests: typeof params[1].includeTests === "boolean" ? params[1].includeTests : undefined,
            maxHops: optionalInt(params[1].maxHops, 1, 16),
          }
        : undefined
      return handlers.fcgImpact ? handlers.fcgImpact(symbol, opts) : { symbol, callers: [], totalCallers: 0 }
    }
    case "fcg.slice": {
      const path = requireString(params[0], "path", 1024)
      assertNotSensitivePath(path)
      const startLine = requireInt(params[1], 1, 1_000_000, "startLine")
      const endLine = requireInt(params[2], startLine, 1_000_000, "endLine")
      if (handlers.fcgSlice) return capReadText(await handlers.fcgSlice(path, startLine, endLine))
      const content = await policy.read(path)
      return capReadText(content.split("\n").slice(startLine - 1, endLine).join("\n"))
    }
    case "fcg.trace": {
      const fromSymbol = requireString(params[0], "fromSymbol", 512)
      const toSymbol = requireString(params[1], "toSymbol", 512)
      const opts = isRecord(params[2]) ? { maxDepth: optionalInt(params[2].maxDepth, 1, 16) } : undefined
      return handlers.fcgTrace ? handlers.fcgTrace(fromSymbol, toSymbol, opts) : []
    }
    case "fcg.affected": {
      const ref = params[0] === undefined ? undefined : requireString(params[0], "ref", 256)
      return handlers.fcgAffected ? handlers.fcgAffected(ref) : []
    }
    case "buffers.list":
      return handlers.buffersList ? handlers.buffersList() : []
    case "buffers.read": {
      const id = requireString(params[0], "id", 1024)
      assertNotSensitivePath(id)
      if (handlers.buffersRead) return capReadText(await handlers.buffersRead(id))
      return capReadText(await policy.read(id))
    }
    case "tests.runAffected": {
      const opts = isRecord(params[0]) ? { ref: optionalString(params[0].ref, 256) } : undefined
      return handlers.testsRunAffected ? handlers.testsRunAffected(opts) : { ok: false, summary: "tests.runAffected handler not attached" }
    }
    case "preview.snapshot":
      return handlers.previewSnapshot ? handlers.previewSnapshot() : { consoleErrorCount: 0, networkErrorCount: 0 }
    case "buffers.proposePatch": {
      const path = requireString(params[0], "path", 1024)
      assertNotSensitivePath(path)
      await policy.resolveForWrite(path)
      const content = requireString(params[1], "content", 256 * 1024)
      const rationale = requireString(params[2], "rationale", 1024)
      const proposalIndex = proposals.length
      proposals.push(Object.freeze({ kind: "patch", path, content, rationale, requiresApproval: true }))
      return { queued: true, proposalIndex }
    }
    case "worktree.proposeCommand": {
      const program = requireString(params[0], "program", 256)
      if (/\s/.test(program) || program.startsWith("-")) throw new TypeError("program must be a single executable token")
      if (!Array.isArray(params[1]) || params[1].length > 64 || params[1].some((arg) => typeof arg !== "string" || arg.length > 4096)) {
        throw new TypeError("args must be an array of strings")
      }
      const rationale = requireString(params[2], "rationale", 1024)
      const proposalIndex = proposals.length
      proposals.push(
        Object.freeze({
          kind: "command",
          program,
          args: Object.freeze([...params[1]] as string[]),
          rationale,
          requiresApproval: true,
        }),
      )
      return { queued: true, proposalIndex }
    }
    default:
      throw new Error(`CODEMODE_UNKNOWN_RPC: ${method}`)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function requireString(value: unknown, field: string, maxLen: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLen) {
    throw new TypeError(`invalid ${field}`)
  }
  return value
}

function optionalString(value: unknown, maxLen: number): string | undefined {
  if (value === undefined) return undefined
  return requireString(value, "option", maxLen)
}

function requireInt(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${field} must be between ${min} and ${max}`)
  }
  return value
}

function optionalInt(value: unknown, min: number, max: number): number | undefined {
  if (value === undefined) return undefined
  return requireInt(value, min, max, "option")
}

const MAX_SDK_READ_CHARS = 64 * 1024
const SAFE_ENV_TEMPLATE_RE = /(?:^|\/)\.env\.(?:example|sample|template|dist)$/i
const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.env(?:\.[^/]+)?$/i,
  /(?:^|\/)\.ssh(?:\/|$)/i,
  /\.(?:pem|key|p8|p12|pfx|jwk|kdbx|jks|keystore)$/i,
  /(?:^|\/)(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.pub)?$/i,
  /(?:^|\/)\.(?:npmrc|netrc|pypirc|aws\/credentials|docker\/config\.json)$/i,
  /(?:^|\/)(?:credentials|secrets?|service[-_]?account[^/]*)\.(?:json|ya?ml|toml|txt|ini)$/i,
  /(?:^|\/)vault\.json$/i,
]

function assertNotSensitivePath(path: string): void {
  const normalized = path.replace(/\\/g, "/").trim()
  if (SAFE_ENV_TEMPLATE_RE.test(normalized)) return
  if (SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(normalized))) {
    throw new Error(`CODEMODE_SENSITIVE_PATH: access to ${normalized} is blocked`)
  }
}

function capReadText(text: string): string {
  if (text.length <= MAX_SDK_READ_CHARS) return text
  return text.slice(0, MAX_SDK_READ_CHARS)
}
