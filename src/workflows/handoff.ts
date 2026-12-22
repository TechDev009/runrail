import { createPortableHandoff, HANDOFF_MAX_BYTES, type PortableHandoff, type PortableHandoffInput } from "../handoff.ts"
import { carryoverText } from "../session/carryover.ts"
import type { TranscriptRecord } from "../transcript/store.ts"

/**
 * Structured multi-leg handoff for Tag Team workflows (Phase 2).
 *
 * Emits a content-free `PortableHandoff` v1 packet (<= 4 KB) for audit/resume state,
 * paired with bounded `carryoverText` (<= 32 KB) when transferring context to the next leg.
 */

export type LegHandoffMode = "portable" | "carryover"

export interface LegHandoffSpec {
  readonly mode: LegHandoffMode
}

export interface LegRecord {
  readonly stepId: string
  readonly legIndex: number
  readonly status: "done" | "paused" | "failed" | "stopped"
  readonly changedPaths: readonly string[]
  readonly verification?: PortableHandoff["verification"]
  readonly portable: PortableHandoff
  readonly carryoverBytes: number
}

export interface BuildLegHandoffInput extends Omit<PortableHandoffInput, "status"> {
  readonly mode: LegHandoffMode
  readonly stepId: string
  readonly legIndex: number
  readonly records?: readonly TranscriptRecord[]
  readonly status?: "done" | "paused" | "failed" | "stopped"
}

export async function buildLegHandoff(input: BuildLegHandoffInput): Promise<{
  readonly leg: LegRecord
  readonly carryover?: string
}> {
  const portable = await createPortableHandoff({
    handoffId: input.handoffId,
    runId: input.runId,
    source: input.source,
    target: input.target,
    objective: input.objective,
    acceptance: input.acceptance,
    status: input.status === "failed" || input.status === "stopped" ? "declined" : "pending",
    completedNodeIds: input.completedNodeIds ?? [],
    remainingNodeIds: input.remainingNodeIds ?? [],
    changedPaths: input.changedPaths ?? [],
    artifacts: input.artifacts ?? [],
    ...(input.workspaceRef === undefined ? {} : { workspaceRef: input.workspaceRef }),
    ...(input.verification === undefined ? {} : { verification: input.verification }),
    ...(input.workspaceDigest === undefined ? {} : { workspaceDigest: input.workspaceDigest }),
    ...(input.blockerCode === undefined ? {} : { blockerCode: input.blockerCode }),
    ...(input.nextActionCode === undefined ? {} : { nextActionCode: input.nextActionCode }),
  })
  const carryover = input.mode === "carryover" && input.records !== undefined ? carryoverText(input.records) : undefined
  const carryoverBytes = carryover === undefined ? 0 : new TextEncoder().encode(carryover).byteLength
  const leg: LegRecord = {
    stepId: input.stepId,
    legIndex: input.legIndex,
    status: input.status ?? "done",
    changedPaths: portable.changedPaths,
    ...(portable.verification === undefined ? {} : { verification: portable.verification }),
    portable,
    carryoverBytes,
  }
  return { leg, ...(carryover === undefined ? {} : { carryover }) }
}

export { HANDOFF_MAX_BYTES }
