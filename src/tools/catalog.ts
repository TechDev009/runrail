import type { NativeTool } from "@nifrajs/coding-agent"
import type { CodeModeHostHandlers } from "../codemode/sdk.ts"
import type { NativeBackgroundCommands } from "../background/native-commands.ts"
import type { WorkspacePolicy } from "../workspace/policy.ts"
import { createApplyPatchTool } from "./apply-patch.ts"
import { createCodeModeTool } from "./code-mode.ts"
import { createEditFileTool } from "./edit-file.ts"
import { createFindFilesTool } from "./find-files.ts"
import { createListFilesTool } from "./list-files.ts"
import { createReadFileTool } from "./read-file.ts"
import { createCommandOutputTool, createCommandStopTool, createRunCommandTool } from "./run-command.ts"
import { createRunVerificationTool } from "./run-verification.ts"
import { createSearchFilesTool } from "./search-files.ts"
import { createUpdatePlanTool } from "./update-plan.ts"
import { createWriteFileTool } from "./write-file.ts"
import { ToolLoopGuard } from "./loop-guard.ts"

export interface ToolCatalogOptions {
  readonly allowWrite?: boolean
  readonly verificationCommand?: string
  readonly verification?: "check" | "assure" | "test"
  /** Lets `run_command` start background commands, read with `command_output` and ended with `command_stop`. */
  readonly background?: NativeBackgroundCommands
  readonly codeModeHandlers?: CodeModeHostHandlers
  /** Set `false` to disable repeated-failure short-circuiting on catalog tools. */
  readonly loopGuard?: boolean | { readonly maxRepeats?: number }
}

export function createToolCatalog(policy: WorkspacePolicy, options: ToolCatalogOptions = {}): readonly NativeTool[] {
  const rawTools: readonly NativeTool[] = [
    createReadFileTool(policy),
    createApplyPatchTool(policy, { allowWrite: options.allowWrite }),
    createWriteFileTool(policy, { allowWrite: options.allowWrite }),
    createEditFileTool(policy, { allowWrite: options.allowWrite }),
    createListFilesTool(policy),
    createFindFilesTool(policy),
    createSearchFilesTool(policy),
    createRunCommandTool(policy, options.background),
    ...(options.background === undefined ? [] : [createCommandOutputTool(options.background), createCommandStopTool(options.background)]),
    createRunVerificationTool(policy, {
      command: options.verificationCommand,
      verification: options.verification,
    }),
    createCodeModeTool(policy, { handlers: options.codeModeHandlers }),
    createUpdatePlanTool(),
  ]
  if (options.loopGuard === false) return Object.freeze(rawTools)
  const guard = new ToolLoopGuard(typeof options.loopGuard === "object" ? options.loopGuard : undefined)
  return Object.freeze(rawTools.map((tool) => guard.wrap(tool)))
}

export {
  DEFAULT_CORE_TOOL_NAMES,
  LOAD_TOOLS_NAME,
  createDeferredToolCatalog,
  type DeferredToolCatalog,
  type DeferredToolCatalogOptions,
} from "./deferred.ts"
