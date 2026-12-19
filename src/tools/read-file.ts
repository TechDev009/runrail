import type { NativeTool } from "@nifrajs/coding-agent"
import { fnv1a64Hex } from "../providers/tool-history.ts"
import type { WorkspacePolicy } from "../workspace/policy.ts"

const MIN_DEDUP_READ_CHARS = 1_024
const MAX_CACHED_READS = 128

interface CachedRead {
  readonly hash: string
  readonly bytes: number
  readonly lines: number
}

export function createReadFileTool(policy: WorkspacePolicy): NativeTool {
  const seen = new Map<string, CachedRead>()
  return {
    name: "read_file",
    description: "Read one non-sensitive UTF-8 file inside the authorized workspace. Repeated unchanged reads return a short pointer unless force: true.",
    capabilities: ["read"],
    execute: async (input) => {
      const { path, force } = parseReadInput(input)
      const content = await policy.read(path)
      const hash = fnv1a64Hex(content)
      const bytes = Buffer.byteLength(content, "utf8")
      const lines = content.length === 0 ? 0 : content.split("\n").length
      const prior = seen.get(path)
      seen.delete(path)
      seen.set(path, { hash, bytes, lines })
      while (seen.size > MAX_CACHED_READS) {
        const oldest = seen.keys().next()
        if (oldest.done === true) break
        seen.delete(oldest.value)
      }
      if (!force && prior !== undefined && prior.hash === hash && content.length >= MIN_DEDUP_READ_CHARS) {
        return {
          path,
          unchanged: true,
          hash,
          bytes,
          lines,
          note: "File unchanged since earlier read in this session; reuse prior content or pass force: true to re-read in full.",
        }
      }
      return { path, content }
    },
  }
}

function parseReadInput(input: unknown): { readonly path: string; readonly force: boolean } {
  if (input === null || typeof input !== "object" || typeof (input as { path?: unknown }).path !== "string")
    throw new TypeError("read_file input requires a path")
  const force = (input as { force?: unknown }).force
  if (force !== undefined && typeof force !== "boolean")
    throw new TypeError("read_file force must be a boolean")
  return { path: (input as { path: string }).path, force: force === true }
}
