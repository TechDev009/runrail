/**
 * Lightweight, in-memory token-savings telemetry for a single session.
 * All counters are non-negative safe integers; `snapshot()` returns a frozen copy.
 */

export interface TokenSavingsSnapshot {
  readonly pithCondensations: number
  readonly pithSavedBytes: number
  readonly readDedupHits: number
  readonly readDedupSavedChars: number
  readonly maskedChars: number
  readonly compactedMessages: number
  readonly deferredSchemaSavedChars: number
  readonly effortStepDowns: number
  readonly tierDowngrades: number
}

export const EMPTY_TOKEN_SAVINGS: TokenSavingsSnapshot = Object.freeze({
  pithCondensations: 0,
  pithSavedBytes: 0,
  readDedupHits: 0,
  readDedupSavedChars: 0,
  maskedChars: 0,
  compactedMessages: 0,
  deferredSchemaSavedChars: 0,
  effortStepDowns: 0,
  tierDowngrades: 0,
})

function safeDelta(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

export class TokenSavingsTracker {
  private current: TokenSavingsSnapshot = EMPTY_TOKEN_SAVINGS

  snapshot(): TokenSavingsSnapshot {
    return this.current
  }

  recordPith(originalBytes: number, outputBytes: number): void {
    const saved = safeDelta(originalBytes - outputBytes)
    if (saved <= 0) return
    this.update({
      pithCondensations: this.current.pithCondensations + 1,
      pithSavedBytes: this.current.pithSavedBytes + saved,
    })
  }

  recordReadDedup(savedChars: number): void {
    const saved = safeDelta(savedChars)
    if (saved <= 0) return
    this.update({
      readDedupHits: this.current.readDedupHits + 1,
      readDedupSavedChars: this.current.readDedupSavedChars + saved,
    })
  }

  recordMasked(savedChars: number): void {
    const saved = safeDelta(savedChars)
    if (saved <= 0) return
    this.update({ maskedChars: this.current.maskedChars + saved })
  }

  recordCompacted(messageCount: number, savedChars: number): void {
    const count = safeDelta(messageCount)
    const saved = safeDelta(savedChars)
    if (count <= 0 && saved <= 0) return
    this.update({
      compactedMessages: this.current.compactedMessages + count,
      maskedChars: this.current.maskedChars + saved,
    })
  }

  recordDeferredSchemaSavings(savedChars: number): void {
    const saved = safeDelta(savedChars)
    if (saved <= 0) return
    this.update({
      deferredSchemaSavedChars: this.current.deferredSchemaSavedChars + saved,
    })
  }

  recordEffortStepDown(): void {
    this.update({ effortStepDowns: this.current.effortStepDowns + 1 })
  }

  recordTierDowngrade(): void {
    this.update({ tierDowngrades: this.current.tierDowngrades + 1 })
  }

  reset(): void {
    this.current = EMPTY_TOKEN_SAVINGS
  }

  private update(changes: Partial<TokenSavingsSnapshot>): void {
    this.current = Object.freeze({ ...this.current, ...changes })
  }
}

export function createTokenSavingsTracker(): TokenSavingsTracker {
  return new TokenSavingsTracker()
}
