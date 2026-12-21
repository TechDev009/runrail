import { parseSetup, type Setup } from "../setups/schema.ts"
import { compileWorkflow, parseWorkflow, workflowGraph, type Workflow, type WorkflowGraph } from "../workflows/schema.ts"

/**
 * Thin agent-drivable CLI command dispatcher (Phase 5).
 *
 * Returns structured JSON for read-only inspection, validation, and graph export.
 * Never bypasses user approval gates or `confirm: true` mutations.
 */

export type AgentCliCommand =
  | { readonly command: "workflow.validate"; readonly input: unknown }
  | { readonly command: "workflow.graph"; readonly input: unknown }
  | { readonly command: "workflow.compile"; readonly input: unknown }
  | { readonly command: "setup.validate"; readonly input: unknown }

export interface AgentCliResult {
  readonly ok: boolean
  readonly command: string
  readonly data?: unknown
  readonly error?: { readonly code: string; readonly message: string }
}

export function runAgentCliCommand(cmd: AgentCliCommand): AgentCliResult {
  try {
    switch (cmd.command) {
      case "workflow.validate": {
        const workflow: Workflow = parseWorkflow(cmd.input)
        return { ok: true, command: cmd.command, data: { id: workflow.id, name: workflow.name, steps: workflow.steps.length, readOnly: workflow.readOnly === true } }
      }
      case "workflow.graph": {
        const workflow: Workflow = parseWorkflow(cmd.input)
        const graph: WorkflowGraph = workflowGraph(workflow)
        return { ok: true, command: cmd.command, data: graph }
      }
      case "workflow.compile": {
        const workflow: Workflow = parseWorkflow(cmd.input)
        return { ok: true, command: cmd.command, data: compileWorkflow(workflow) }
      }
      case "setup.validate": {
        const setup: Setup = parseSetup(cmd.input)
        return {
          ok: true,
          command: cmd.command,
          data: {
            id: setup.id,
            name: setup.name,
            councilSeats: setup.roles.council?.length ?? 0,
            hasSynthesizer: setup.roles.synthesizer !== undefined,
          },
        }
      }
    }
  } catch (error) {
    const code = error instanceof Error && "code" in error && typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "CLI_INVALID"
    const message = error instanceof Error ? error.message : "command failed"
    return { ok: false, command: cmd.command, error: { code, message } }
  }
}
