import type { NativeTool } from "@nifrajs/coding-agent"
import { canonicalizeJson, fnv1a64Hex } from "../providers/tool-history.ts"

export interface ToolLoopGuardOptions {
  /** Number of consecutive identical failures before short-circuiting the next identical call. */
  readonly maxRepeats?: number
}

export interface LoopGuardRejection {
  readonly ok: false
  readonly loopGuarded: true
  readonly error: "LOOP_GUARD"
  readonly tool: string
  readonly consecutiveFailures: number
  readonly message: string
}

const DEFAULT_MAX_REPEATS = 3

/**
 * Prevents an agent from burning turns repeating the exact same failing tool call.
 *
 * Tracks the most recent consecutive failing call signature (`toolName + length + 64-bit hash
 * of canonical JSON input`). Once `maxRepeats` identical failures occur in a row, the next
 * identical invocation is short-circuited without re-running the underlying tool and returns
 * a structured hint. Any succeeding call or different call signature resets the streak.
 */
export class ToolLoopGuard {
  private readonly maxRepeats: number
  private lastSignature: string | undefined
  private streak = 0

  constructor(options: ToolLoopGuardOptions = {}) {
    const repeats = options.maxRepeats ?? DEFAULT_MAX_REPEATS
    if (!Number.isSafeInteger(repeats) || repeats < 2 || repeats > 20) {
      throw new RangeError("maxRepeats must be an integer between 2 and 20")
    }
    this.maxRepeats = repeats
  }

  /** Wrap a `NativeTool` so repeated identical failing calls are short-circuited. */
  wrap(tool: NativeTool): NativeTool {
    return {
      ...tool,
      execute: async (input, context) => {
        const signature = callSignature(tool.name, input)
        if (signature === this.lastSignature && this.streak >= this.maxRepeats) {
          const rejection: LoopGuardRejection = {
            ok: false,
            loopGuarded: true,
            error: "LOOP_GUARD",
            tool: tool.name,
            consecutiveFailures: this.streak,
            message: `Blocked repeated identical failing call to ${tool.name} after ${this.streak} consecutive failures. Change inputs or strategy instead of retrying verbatim.`,
          }
          return rejection
        }

        try {
          const result = await tool.execute(input, context)
          if (isFailedResult(result)) {
            this.recordFailure(signature)
          } else {
            this.reset()
          }
          return result
        } catch (error) {
          this.recordFailure(signature)
          throw error
        }
      },
    }
  }

  /** Reset failure streak state explicitly (e.g. on a new user turn). */
  reset(): void {
    this.lastSignature = undefined
    this.streak = 0
  }

  private recordFailure(signature: string): void {
    if (this.lastSignature === signature) {
      this.streak += 1
    } else {
      this.lastSignature = signature
      this.streak = 1
    }
  }
}

function isFailedResult(result: unknown): boolean {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return false
  const record = result as { readonly ok?: unknown; readonly status?: unknown }
  if (record.ok === false) return true
  if (typeof record.status === "number" && record.status !== 0) return true
  return false
}

function callSignature(name: string, input: unknown): string {
  let serialized: string
  try {
    serialized = JSON.stringify(canonicalizeJson(input), (_key, value) => (typeof value === "bigint" ? `${value}n` : value)) ?? "undefined"
  } catch {
    serialized = String(input)
  }
  return `${name}:${serialized.length}:${fnv1a64Hex(serialized)}`
}
