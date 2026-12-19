import type { NativeTool } from "@nifrajs/coding-agent"
import { runNifraVerification } from "@nifrajs/coding-agent"
import type { WorkspacePolicy } from "../workspace/policy.ts"
import { condenseWithPith } from "./pith-condenser.ts"

const VERIFICATION_CONDENSE_BUDGET_BYTES = 16 * 1024

export function createRunVerificationTool(
  policy: WorkspacePolicy,
  options: { readonly command?: string; readonly verification?: "check" | "assure" | "test" } = {},
): NativeTool {
  return {
    name: "run_verification",
    description: "Run one bounded Nifra verification gate in the authorized workspace.",
    capabilities: ["process"],
    requiresApproval: true,
    execute: async (input) => {
      const name = parseVerification(input, options.verification ?? "check")
      const { ok, status, ...rest } = await runNifraVerification(name, {
        cwd: policy.root,
        command: options.command,
        timeoutMs: 120_000,
        maxOutputBytes: 64 * 1024,
      })
      const commandHint = options.command ?? name
      const rawOutput = rest.output
      const condensed =
        rawOutput === undefined
          ? null
          : await condenseWithPith({
              text: rawOutput,
              commandHint,
              budgetBytes: VERIFICATION_CONDENSE_BUDGET_BYTES,
            })
      const useCondensed =
        condensed !== null && condensed.condensed && rawOutput !== undefined && condensed.text.length < rawOutput.length
      // `ok` and `status` lead, as `run_command`'s do: the backend reads them from the result text.
      return {
        ok,
        status,
        ...rest,
        ...(useCondensed ? { output: condensed.text, condensed: true } : {}),
        ...(useCondensed && condensed.artifactId !== null ? { artifactId: condensed.artifactId } : {}),
      }
    },
  }
}

function parseVerification(input: unknown, fallback: "check" | "assure" | "test"):
  | "check"
  | "assure"
  | "test" {
  if (input === undefined) return fallback
  if (input === null || typeof input !== "object" || typeof (input as { name?: unknown }).name !== "string")
    throw new TypeError("run_verification input requires a valid gate name")
  const name = (input as { name: string }).name
  if (name !== "check" && name !== "assure" && name !== "test") throw new TypeError("unknown verification gate")
  return name
}
