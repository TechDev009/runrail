import {
  THINKING_LEVELS,
  type ModelCapability,
  type ModelDescriptor,
  type ModelSelection,
  type ModelTier,
  type ThinkingLevel,
} from "./catalog.ts"

/**
 * Dynamic thinking-effort scaling and model tiering.
 *
 * Pure, deterministic heuristics that lower reasoning tokens and model cost on simple,
 * mechanical turns while preserving (or escalating on retry) the configured ceiling for
 * complex, multi-file, security, or failing turns.
 */

export type TurnComplexityLevel = "simple" | "standard" | "complex"

export interface TurnComplexityInput {
  readonly promptText?: string
  readonly messageCount?: number
  readonly consecutiveFailures?: number
  readonly toolCount?: number
  readonly changedFileCount?: number
  readonly hasPendingToolResult?: boolean
}

export interface TurnComplexity {
  readonly level: TurnComplexityLevel
  readonly score: number
  readonly reasons: readonly string[]
}

const COMPLEX_RE = /\b(architect\w*|refactor\w*|migrat\w*|security|vulnerabilit\w*|race\s+condition|deadlock|memory\s+leak|perf\w*|optimiz\w*|debug\w*|root\s+cause|multi[- ]file|concurren\w*|cryptograph\w*|auth\w*|redesign)\b/i
const SIMPLE_RE = /\b(rename|typo|format|lint|list|show|read|print|explain\s+briefly|what\s+is|where\s+is|find\s+the\s+file|check\s+status|git\s+status|git\s+diff)\b/i

/** Score a turn's likely reasoning demand from lightweight local signals (no model call). */
export function classifyTurnComplexity(input: TurnComplexityInput): TurnComplexity {
  let score = 0
  const reasons: string[] = []
  const prompt = (input.promptText ?? "").trim()
  const failures = Math.max(0, Math.floor(input.consecutiveFailures ?? 0))
  const changedFiles = Math.max(0, Math.floor(input.changedFileCount ?? 0))
  const messageCount = Math.max(0, Math.floor(input.messageCount ?? 0))

  if (failures >= 2) {
    score += 3
    reasons.push("repeated-failures")
  } else if (failures === 1) {
    score += 1
    reasons.push("recent-failure")
  }

  if (changedFiles >= 4) {
    score += 2
    reasons.push("multi-file-change")
  }

  if (prompt.length >= 1_200) {
    score += 2
    reasons.push("long-prompt")
  }

  if (COMPLEX_RE.test(prompt)) {
    score += 2
    reasons.push("complex-intent")
  } else if (prompt.length > 0 && failures < 2 && SIMPLE_RE.test(prompt)) {
    score -= 2
    reasons.push("mechanical-intent")
  }

  if (messageCount >= 24) {
    score += 1
    reasons.push("deep-context")
  }

  if (input.hasPendingToolResult === true && failures === 0 && !COMPLEX_RE.test(prompt)) {
    score -= 1
    reasons.push("follow-up-tool-step")
  }

  const level: TurnComplexityLevel = score >= 2 ? "complex" : score <= -1 ? "simple" : "standard"
  return Object.freeze({ level, score, reasons: Object.freeze(reasons) })
}

export interface DynamicThinkingOptions {
  /** Allow stepping above the configured level (capped at `high`) after >= 2 consecutive failures. */
  readonly escalateOnRetry?: boolean
  /** Floor applied when stepping down on simple turns. Defaults to `"minimal"`. */
  readonly floor?: Exclude<ThinkingLevel, "off">
}

const HIGH_INDEX = THINKING_LEVELS.indexOf("high")

/**
 * Resolve the effective thinking level for a turn.
 * - Never enables thinking when the user configured `"off"`.
 * - Steps down on `simple` turns, holds on `standard`, keeps ceiling on `complex`.
 * - Optionally escalates on repeated failures (`>= 2`) up to `"high"`.
 */
export function resolveDynamicThinking(
  configured: ThinkingLevel,
  complexity: TurnComplexity,
  options: DynamicThinkingOptions = {},
): ThinkingLevel {
  if (configured === "off") return "off"
  const configuredIdx = THINKING_LEVELS.indexOf(configured)
  const floorLevel = options.floor ?? "minimal"
  const floorIdx = THINKING_LEVELS.indexOf(floorLevel)

  if (complexity.level === "simple") {
    const stepDown = configuredIdx >= HIGH_INDEX ? 2 : 1
    const targetIdx = Math.max(floorIdx, configuredIdx - stepDown)
    return THINKING_LEVELS[Math.min(targetIdx, configuredIdx)]!
  }

  if (complexity.level === "complex" && options.escalateOnRetry === true && complexity.reasons.includes("repeated-failures")) {
    if (configuredIdx >= HIGH_INDEX) return configured
    return THINKING_LEVELS[Math.min(HIGH_INDEX, configuredIdx + 1)]!
  }

  return configured
}

export interface TieredModelChoice {
  readonly descriptor: ModelDescriptor
  readonly downgraded: boolean
  readonly reason: string
}

const TIER_PREFERENCE: Readonly<Record<TurnComplexityLevel, readonly ModelTier[]>> = Object.freeze({
  simple: Object.freeze(["cheap", "fast", "strong"] as const),
  standard: Object.freeze(["fast", "strong", "cheap"] as const),
  complex: Object.freeze(["strong", "fast", "cheap"] as const),
})

/**
 * Select the most cost-effective model matching `selection` and `complexity`.
 * Explicit `selection.id` or `selection.tier` pins are always honored verbatim.
 */
export function selectTieredModel(
  selection: ModelSelection,
  available: readonly ModelDescriptor[],
  complexity: TurnComplexity,
  consecutiveFailures = 0,
): TieredModelChoice | undefined {
  if (available.length === 0) return undefined
  const required = new Set<ModelCapability>(selection.requiredCapabilities ?? [])
  const eligible = available
    .filter((model) => [...required].every((cap) => model.capabilities.includes(cap)))
    .sort((left, right) => left.id.localeCompare(right.id))
  if (eligible.length === 0) return undefined

  if (selection.id !== undefined) {
    const pinned = eligible.find((model) => model.id === selection.id)
    return pinned === undefined
      ? undefined
      : Object.freeze({ descriptor: pinned, downgraded: false, reason: "pinned-id" })
  }

  if (selection.tier !== undefined) {
    const pinnedTier = eligible.find((model) => model.tier === selection.tier)
    return pinnedTier === undefined
      ? undefined
      : Object.freeze({ descriptor: pinnedTier, downgraded: false, reason: "pinned-tier" })
  }

  const effectiveLevel: TurnComplexityLevel =
    consecutiveFailures >= 1 && complexity.level === "simple" ? "standard" : complexity.level
  const preference = TIER_PREFERENCE[effectiveLevel]
  for (const tier of preference) {
    const match = eligible.find((model) => model.tier === tier)
    if (match !== undefined) {
      const downgraded = effectiveLevel === "simple" && (tier === "cheap" || tier === "fast")
      return Object.freeze({
        descriptor: match,
        downgraded,
        reason: `tier-${effectiveLevel}->${tier}`,
      })
    }
  }

  return Object.freeze({ descriptor: eligible[0]!, downgraded: false, reason: "fallback-first" })
}
