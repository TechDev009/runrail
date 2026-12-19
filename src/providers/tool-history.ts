import type { NativeMessage } from "@nifrajs/coding-agent"

/**
 * The native loop keeps a tool result as `{ role: "tool", name, text }` and drops the call that
 * produced it. Hosted APIs reject a tool result that does not answer a recorded call, so each
 * provider port remembers the calls it returned and replays them in its own wire shape.
 *
 * A call is keyed by its position among the tool results of the conversation: the result of the
 * call returned for a request holding N tool results is tool result N of every later request, and
 * it sits where that request ended. A result at any other position came from a call this port
 * did not make (a rewound or restored conversation) and is not paired.
 * Memory is per port and in-process only; it never reaches a transcript or a log.
 */
export class ToolCallMemory<Call> {
  private readonly calls = new Map<number, { readonly name: string; readonly at: number; readonly call: Call }>()

  constructor(private readonly limit = 512) {}

  /** Record the call a port is about to return for `messages`. */
  remember(messages: readonly NativeMessage[], name: string, call: Call): void {
    const ordinal = messages.reduce((count, message) => (message.role === "tool" ? count + 1 : count), 0)
    this.calls.delete(ordinal)
    this.calls.set(ordinal, { name, at: messages.length, call })
    while (this.calls.size > this.limit) {
      const oldest = this.calls.keys().next()
      if (oldest.done === true) break
      this.calls.delete(oldest.value)
    }
  }

  /** The call behind tool result `ordinal` at message `index`, when this port returned it and the tool name agrees. */
  recall(ordinal: number, name: string, index: number): Call | undefined {
    const entry = this.calls.get(ordinal)
    return entry !== undefined && entry.name === name && entry.at === index ? entry.call : undefined
  }
}

/** A tool result whose call is not remembered (new port, restored history) is sent as plain text. */
export function toolResultText(name: string, text: string): string {
  return `[result of tool ${name}]\n${text}`
}

// ---------------------------------------------------------------------------------------------
// Calls restored from the local transcript

/**
 * A tool result rebuilt from the local transcript (after a restart, a model change, or an import)
 * carries the call that produced it, so a port can replay the pair in its own wire shape instead of
 * flattening it to text. `text` is what the model said before the call.
 */
export interface RestoredToolCall {
  readonly input: unknown
  readonly text?: string
}

export type RestoredToolMessage = NativeMessage & { readonly role: "tool"; readonly call: RestoredToolCall }

export function restoredToolCall(message: NativeMessage): RestoredToolCall | undefined {
  const call = (message as { readonly call?: unknown }).call
  if (message.role !== "tool" || call === null || typeof call !== "object" || Array.isArray(call) || !("input" in call)) return undefined
  const text = (call as { readonly text?: unknown }).text
  return { input: (call as { readonly input: unknown }).input, ...(typeof text === "string" && text.length > 0 ? { text } : {}) }
}

// ---------------------------------------------------------------------------------------------
// Keeping a long conversation inside the model's window

/** What replaces a tool result that was shortened. The call stays, so the model still sees what it did. */
export const SHORTENED_TOOL_RESULT = "[This tool result was removed to keep the conversation within the model's context. Run the tool again if it is needed.]"
const SHORTENED_TEXT_CHARS = 2_000
const SHORTENED_STRING_CHARS = 400
/** The newest messages are never shortened: they are what the model is working on. */
const KEEP_RECENT_MESSAGES = 6

export interface ConversationEntry {
  readonly role: NativeMessage["role"]
  /** Characters this message costs when sent in full: its text plus the arguments of its call. */
  readonly chars: number
}

/** Trigger an early chunked sweep once unmasked history crosses this soft ceiling on large windows. */
const WARM_SOFT_CAP_CHARS = 160_000
/** Minimum stale messages and savings before an early warm sweep moves the KV-cache prefix boundary. */
const WARM_SWEEP_MIN_MESSAGES = 8
const WARM_SWEEP_MIN_SAVINGS_CHARS = 24_000

/**
 * Decides how much of the oldest conversation is sent shortened. Everything before the returned
 * index is: tool results replaced by a note, call arguments and old text clipped. The index only
 * moves forward and moves in large steps, so the start of the request stays the same from one
 * request to the next and a provider's prompt cache keeps matching.
 */
export class ConversationWindow {
  private readonly boundaries = new Map<string, number>()

  constructor(private readonly maxChars: number) {
    if (!Number.isSafeInteger(maxChars) || maxChars < 1_000) throw new RangeError("conversation window is invalid")
  }

  boundary(sessionId: string, entries: readonly ConversationEntry[]): number {
    const limit = Math.max(0, entries.length - KEEP_RECENT_MESSAGES)
    let boundary = Math.min(this.boundaries.get(sessionId) ?? 0, limit)
    let total = 0
    for (const [index, entry] of entries.entries()) total += index < boundary ? shortenedChars(entry) : entry.chars
    if (total > this.maxChars) {
      // Well under the limit, so the next several requests fit without moving the boundary again.
      const target = Math.floor(this.maxChars * 0.6)
      while (boundary < limit && total > target) {
        const entry = entries[boundary]!
        total -= entry.chars - shortenedChars(entry)
        boundary += 1
      }
    } else {
      const softCap = Math.min(this.maxChars, WARM_SOFT_CAP_CHARS)
      const staleCount = limit - boundary
      if (total > softCap && staleCount >= WARM_SWEEP_MIN_MESSAGES) {
        const softTarget = Math.floor(softCap * 0.6)
        let candidate = boundary
        let candidateTotal = total
        while (candidate < limit && candidateTotal > softTarget) {
          const entry = entries[candidate]!
          candidateTotal -= entry.chars - shortenedChars(entry)
          candidate += 1
        }
        if (total - candidateTotal >= WARM_SWEEP_MIN_SAVINGS_CHARS) {
          boundary = candidate
        }
      }
    }
    if (this.boundaries.size >= 64 && !this.boundaries.has(sessionId)) this.boundaries.delete(this.boundaries.keys().next().value as string)
    this.boundaries.set(sessionId, boundary)
    return boundary
  }
}

function shortenedChars(entry: ConversationEntry): number {
  return entry.role === "tool" ? Math.min(entry.chars, SHORTENED_TOOL_RESULT.length + SHORTENED_STRING_CHARS) : Math.min(entry.chars, SHORTENED_TEXT_CHARS)
}

/** Characters of conversation a model with `contextTokens` takes, leaving room for instructions, tools, and the answer. */
export function conversationChars(contextTokens: number | undefined): number {
  const tokens = contextTokens === undefined || !Number.isSafeInteger(contextTokens) || contextTokens < 1 ? 128_000 : contextTokens
  // About three characters a token for code, and two thirds of the window for the conversation.
  return Math.max(24_000, Math.min(1_500_000, tokens * 2))
}

export function shortenText(text: string): string {
  return text.length <= SHORTENED_TEXT_CHARS ? text : `${clipString(text, SHORTENED_TEXT_CHARS)}\n[...]`
}

/** Call arguments with every long string clipped. The shape stays, so the call still reads as the call it was. */
export function shortenToolInput(input: unknown, depth = 0): unknown {
  if (typeof input === "string") return input.length <= SHORTENED_STRING_CHARS ? input : `${clipString(input, SHORTENED_STRING_CHARS)} [...]`
  if (input === null || typeof input !== "object") return input
  if (depth >= 6) return Array.isArray(input) ? [] : {}
  if (Array.isArray(input)) return input.slice(0, 32).map((item) => shortenToolInput(item, depth + 1))
  return Object.fromEntries(Object.entries(input).slice(0, 64).map(([key, value]) => [key, shortenToolInput(value, depth + 1)]))
}

function clipString(value: string, max: number): string {
  let end = max
  const code = value.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return value.slice(0, end)
}

const PITH_RAW_ARTIFACT_RE = /\braw=([0-9a-f]{64})\b/

/**
 * Cache-aware observation masking for older tool results before the window boundary.
 * - Never inflates a tool result: if the masked stub (including any `pith` artifact tag)
 *   would not be strictly shorter than `text`, returns `text` verbatim.
 * - Preserves `pith` SHA-256 recovery IDs when present so the model can still slice raw output.
 * - Otherwise returns `SHORTENED_TOOL_RESULT`.
 */
export function maskToolResult(text: string): string {
  if (text.length <= SHORTENED_TOOL_RESULT.length) return text
  const match = PITH_RAW_ARTIFACT_RE.exec(text)
  if (match !== null) {
    const tagged = `${SHORTENED_TOOL_RESULT} [raw=${match[1]}]`
    return tagged.length < text.length ? tagged : text
  }
  return SHORTENED_TOOL_RESULT
}

/**
 * Recursively sorts plain-object keys so JSON-serialized tool schemas are byte-identical
 * across turns and restarts, preventing accidental provider KV-cache prefix busts.
 * Preserves non-plain objects (e.g. Date) and guards against circular references.
 */
export function canonicalizeJson(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== "object" || depth >= 16) return value
  if (seen.has(value)) return "[Circular]"
  if (Array.isArray(value)) {
    seen.add(value)
    try {
      return value.map((item) => canonicalizeJson(item, depth + 1, seen))
    } finally {
      seen.delete(value)
    }
  }
  const proto = Object.getPrototypeOf(value) as unknown
  if (proto !== Object.prototype && proto !== null) return value
  seen.add(value)
  try {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalizeJson((value as Record<string, unknown>)[key], depth + 1, seen)
    }
    return sorted
  } finally {
    seen.delete(value)
  }
}

/**
 * Returns tools sorted deterministically by `name` (ASCII lexical order) with their paired
 * descriptions kept in sync so tool ordering never fluctuates across turns.
 */
export function canonicalizeTools<T extends { readonly name: string }>(
  tools: readonly T[],
  descriptions: readonly string[],
): readonly { readonly tool: T; readonly description: string }[] {
  return tools
    .map((tool, index) => ({ tool, description: descriptions[index] ?? "" }))
    .sort((left, right) => (left.tool.name < right.tool.name ? -1 : left.tool.name > right.tool.name ? 1 : 0))
}

/**
 * Deterministic 64-bit FNV-1a hex digest (16 lowercase hex chars) for cache-key disambiguation
 * and compact call signatures without external dependencies.
 */
export function fnv1a64Hex(input: string): string {
  let hash = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  const mask = 0xffffffffffffffffn
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i))
    hash = (hash * prime) & mask
  }
  return hash.toString(16).padStart(16, "0")
}

/**
 * Builds a stable, bounded OpenAI `prompt_cache_key` from `sessionId` (<= 64 ASCII chars).
 * Long session IDs include a 64-bit hash of the full raw ID so distinct sessions sharing a
 * long prefix never collide.
 */
export function promptCacheKey(sessionId: string): string | undefined {
  const trimmed = sessionId.trim()
  const cleaned = trimmed.replace(/[^A-Za-z0-9._:-]/g, "_")
  if (cleaned.length === 0) return undefined
  if (cleaned.length <= 61) return `rr_${cleaned}`
  return `rr_${cleaned.slice(0, 44)}_${fnv1a64Hex(trimmed)}`
}

export interface HistoryCompactionOptions {
  /** Minimum stale prose messages before producing a checkpoint. Defaults to 4. */
  readonly minMessages?: number
  /** Maximum characters in the emitted checkpoint message. Defaults to 1600. */
  readonly maxChars?: number
}

export interface HistoryCompactionResult {
  readonly messages: readonly NativeMessage[]
  readonly compactedCount: number
  readonly savedChars: number
}

const COMPACT_SIGNAL_RE = /\b(error|failed|fix(?:ed)?|decision|decided|todo|next|note|changed|updated|added|removed|verified|pass(?:ed)?)\b|[\w./-]+\.(?:ts|tsx|js|jsx|rs|py|go|json|md)\b|raw=[0-9a-f]{64}/i

/**
 * Deterministic, zero-LLM extractive compaction of older messages before `boundary`.
 * Never inflates history: if the checkpoint is not strictly shorter than the replaced
 * messages (or fewer than `minMessages` precede `boundary`), returns input unchanged.
 */
export function compactHistoryMessages(
  messages: readonly NativeMessage[],
  boundary: number,
  options: HistoryCompactionOptions = {},
): HistoryCompactionResult {
  const minMessages = Math.max(2, Math.floor(options.minMessages ?? 4))
  const maxChars = Math.max(256, Math.min(8_000, Math.floor(options.maxChars ?? 1_600)))
  const cut = Math.max(0, Math.min(boundary, messages.length))
  if (cut < minMessages) {
    return { messages, compactedCount: 0, savedChars: 0 }
  }

  const head = messages.slice(0, cut)
  const tail = messages.slice(cut)
  let originalChars = 0
  const highlights: string[] = []
  const seen = new Set<string>()
  const artifacts = new Set<string>()

  for (const msg of head) {
    const text = msg.text ?? ""
    originalChars += text.length
    for (const artMatch of text.matchAll(new RegExp(PITH_RAW_ARTIFACT_RE.source, "g"))) {
      if (artifacts.size >= 4) break
      artifacts.add(artMatch[1]!)
    }
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim().replace(/\s+/g, " ")
      if (line.length < 8 || !COMPACT_SIGNAL_RE.test(line)) continue
      const clipped = line.length <= 160 ? line : `${line.slice(0, 157).trimEnd()}...`
      const entry = `- ${msg.role}: ${clipped}`
      if (!seen.has(entry)) {
        seen.add(entry)
        highlights.push(entry)
      }
      if (highlights.length >= 24) break
    }
  }

  const header = `[Earlier context checkpoint (${head.length} messages compacted)]`
  const lines: string[] = [header]
  let used = header.length
  for (const line of highlights) {
    const add = line.length + 1
    if (used + add > maxChars - (artifacts.size > 0 ? 120 : 0)) break
    lines.push(line)
    used += add
  }
  if (artifacts.size > 0) {
    const suffix = `[artifacts: ${[...artifacts].slice(0, 4).join(", ")}]`
    if (used + suffix.length + 1 <= maxChars) lines.push(suffix)
  }

  const summary = lines.join("\n")
  if (summary.length >= originalChars) {
    return { messages, compactedCount: 0, savedChars: 0 }
  }

  const checkpoint: NativeMessage = { role: "assistant", text: summary }
  return {
    messages: [checkpoint, ...tail],
    compactedCount: head.length,
    savedChars: originalChars - summary.length,
  }
}
