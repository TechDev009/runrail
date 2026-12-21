import { homedir } from "node:os"
import { isVendorMark, TurnCheckpoints, type TurnCheckpoint, type VendorMark } from "../checkpoints/turns.ts"
import { nifraApplies, nifraMcpServer, verificationGateAvailable, type NifraUse } from "../nifra.ts"
import type {
  AgentBackend,
  AgentEvent,
  AgentSessionSnapshot,
  ForkSessionResult,
  ReloadResult,
} from "@nifrajs/agent-protocol"
import {
  CodingAgentHost,
  discoverExtensions,
  ExtensionHost,
  FileSessionStore,
  NIFRA_AGENT_INSTRUCTIONS,
  ReplayBackend,
  type SessionStore,
  type ApprovalTimeout,
  type NativeApprovalPort,
  type NativeModelPort,
  type NativeTool,
  type PiBackendOptions,
  type UiExtensionHost,
  validateExtensionModule,
} from "@nifrajs/coding-agent"
import {
  ModelCatalog,
  ModelCatalogError,
  createModelCatalog,
  createRoutedModelPort,
  type ModelAdapter,
  type ModelDescriptor,
  type ModelSelection,
  type RoutedModelPort,
} from "../model/catalog.ts"
import {
  ContextResourceSet,
  createContextAwareModelPort,
  createContextResourceSet,
  type ContextResourceOptions,
  type RunrailPromptInput,
} from "../context/resources.ts"
import {
  applyBehaviorToolPolicy,
  createBehaviorApprovalPort,
  DEFAULT_BEHAVIOR_CONFIG,
  filterToolsForMode,
  loadBehaviorForSession,
  resolveBehaviorConfigPath,
  SessionApprovalRules,
  type BehaviorConfig,
  type BehaviorMcpServer,
  type BehaviorPermissionRule,
} from "../behavior/config.ts"
import type { PiExtensionHost } from "../plugins/pi/extensions.ts"
import { createDeferredToolCatalog, createToolCatalog, type DeferredToolCatalog, type DeferredToolCatalogOptions } from "../tools/catalog.ts"
import { classifyTurnComplexity, resolveDynamicThinking, selectTieredModel, type DynamicThinkingOptions } from "../model/tiering.ts"
import { EMPTY_TOKEN_SAVINGS, TokenSavingsTracker, type TokenSavingsSnapshot } from "../runtime/savings.ts"
import { THINKING_LEVELS, type ThinkingLevel } from "../model/catalog.ts"
import { HarnessLaunchError, MAX_APPEND_SYSTEM_PROMPT, deriveHarnessLaunch, isHarnessModelId, type HarnessLaunchOptions } from "../harness/launch.ts"
import type { RunrailSessionOptions } from "../session.ts"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function piUsesNifra(options: Pick<PiBackendOptions, "appendSystemPrompt" | "enableNifraTools">): boolean {
  return options.enableNifraTools === true || options.appendSystemPrompt === NIFRA_AGENT_INSTRUCTIONS
}

export function createPiOptions(options: RunrailSessionOptions, extraArgs: readonly string[] = []): Pick<PiBackendOptions, "command" | "args" | "rpcArgs" | "env" | "sessionDir" | "noSession" | "reloadCommand" | "enableReloadBridge" | "appendSystemPrompt" | "enableNifraTools" | "maxEventQueueSize"> {
  const command = options.pi?.command ?? process.env.RUNRAIL_PI_COMMAND
  const sessionDir = options.pi?.sessionDir ?? options.sessionDir
  const args = [...piSelectionArguments(options), ...extraArgs]
  const nifra = nifraApplies(options.nifra, options.cwd)
  return {
    ...(options.pi ?? {}),
    ...(args.length === (options.pi?.args?.length ?? 0) ? {} : { args }),
    ...(command === undefined ? {} : { command }),
    ...(sessionDir === undefined ? {} : { sessionDir }),
    // Pi is told it works in a Nifra project, and gets Nifra's tools, only when it does.
    ...(options.pi?.appendSystemPrompt === undefined && nifra ? { appendSystemPrompt: NIFRA_AGENT_INSTRUCTIONS } : {}),
    enableNifraTools: options.pi?.enableNifraTools ?? nifra,
  }
}

const PI_THINKING: ReadonlySet<string> = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"])

/**
 * A model and a thinking level chosen in Runrail travel to Pi as its own `--model` and `--thinking`
 * flags. Pi resolves the model (`provider/id`, or a pattern) against the logins it holds itself.
 * A flag the caller already put on Pi's command line is left as written.
 */
export function piSelectionArguments(options: RunrailSessionOptions): readonly string[] {
  const given = options.pi?.args ?? []
  const selection = options.backend === "pi" ? options.modelSelection : undefined
  if (selection === undefined) return given
  const args = [...given]
  if (selection.id !== undefined && !given.includes("--model")) {
    // Never a leading hyphen: the id is one argument on Pi's command line.
    if (!isHarnessModelId(selection.id)) throw new HarnessLaunchError("model is invalid")
    args.push("--model", selection.id)
  }
  if (selection.thinking !== undefined && PI_THINKING.has(selection.thinking) && !given.includes("--thinking")) args.push("--thinking", selection.thinking)
  return Object.freeze(args)
}

export function withoutSkillPaths(context: ContextResourceOptions | undefined): ContextResourceOptions | undefined {
  if (context?.skillPaths === undefined) return context
  const { skillPaths: _moved, ...rest } = context
  return rest
}

/** The home whose user-wide skill folders are read, or undefined when they are not. */
/** Plan mode with none of the file's servers or connector grants: what a read-only thread may reach is the project itself. */
export function readOnlyBehavior(loaded: BehaviorConfig | undefined): BehaviorConfig {
  const { integrations: _grants, ...rest } = loaded ?? DEFAULT_BEHAVIOR_CONFIG
  return Object.freeze({ ...rest, mode: "plan", mcpServers: Object.freeze([]) })
}

export function userSkillHome(value: RunrailSessionOptions["userSkills"], behavior: BehaviorConfig | undefined): string | undefined {
  if (value === undefined) return behavior?.userSkillRoots === true ? homedir() : undefined
  if (typeof value === "boolean") return value ? homedir() : undefined
  if (!isRecord(value) || typeof value.home !== "string") throw new Error("USER_SKILLS_INVALID")
  return value.home
}


export function withActivePiTools(port: NativeModelPort, host: PiExtensionHost): NativeModelPort {
  return new Proxy(port, {
    get(target, property) {
      if (property === "complete") return (request: Parameters<NativeModelPort["complete"]>[0]) => target.complete({ ...request, tools: request.tools.filter((tool) => host.isToolActive(tool.name)) })
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

/**
 * Restricts each model request's declared tools to core tools, `load_tools`, and any deferred
 * tools activated so far in the session. Host execution still sees the full policy-filtered set.
 */
export function withDeferredActiveTools(port: NativeModelPort, catalog: DeferredToolCatalog, fallbackSessionId?: string): NativeModelPort {
  return new Proxy(port, {
    get(target, property) {
      if (property === "complete") {
        return (request: Parameters<NativeModelPort["complete"]>[0]) => {
          const active = catalog.activeTools(fallbackSessionId ?? request.sessionId)
          return target.complete({ ...request, tools: active })
        }
      }
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

const TOOL_ERROR_RE = /("error"\s*:|^error:|\bexit[_ ]code"?\s*[:=]\s*[1-9]|\bFAILED\b)/i

/**
 * Dynamically scales thinking effort per request using local complexity signals while keeping
 * a bounded cache of lazily-created ports keyed by `<modelId>:<thinking>`.
 */
export function withDynamicEffortAndTiering(
  router: RoutedModelPort,
  catalog: ModelCatalog,
  cwd: string,
  selection: ModelSelection,
  effortOptions: DynamicThinkingOptions | undefined,
  enableTiering: boolean,
  savings?: TokenSavingsTracker,
): NativeModelPort {
  const portCache = new Map<string, NativeModelPort>()
  const failuresBySession = new Map<string, number>()
  let lastUsedPort: NativeModelPort | undefined

  return new Proxy(router, {
    get(target, property) {
      if (property === "takeUsage") {
        return () => {
          const port = (lastUsedPort ?? router) as unknown
          lastUsedPort = undefined
          return isRecord(port) && typeof port.takeUsage === "function" ? port.takeUsage() : undefined
        }
      }
      if (property === "complete") {
        return async function* (request: Parameters<NativeModelPort["complete"]>[0]) {
          const current = router.current
          const sessionKey = request.sessionId ?? "default"
          const last = request.messages.at(-1)
          let consecutiveFailures = failuresBySession.get(sessionKey) ?? 0
          if (last?.role === "user") {
            consecutiveFailures = 0
          } else if (last?.role === "tool") {
            consecutiveFailures = TOOL_ERROR_RE.test(last.text.slice(0, 512)) ? consecutiveFailures + 1 : 0
          }
          if (failuresBySession.size >= 64 && !failuresBySession.has(sessionKey)) {
            const oldest = failuresBySession.keys().next()
            if (oldest.done !== true) failuresBySession.delete(oldest.value)
          }
          failuresBySession.set(sessionKey, consecutiveFailures)

          let promptText = ""
          for (let i = request.messages.length - 1; i >= 0; i -= 1) {
            const msg = request.messages[i]
            if (msg?.role === "user") {
              promptText = msg.text
              break
            }
          }
          const complexity = classifyTurnComplexity({
            promptText,
            messageCount: request.messages.length,
            consecutiveFailures,
            hasPendingToolResult: last?.role === "tool",
          })
          const targetThinking: ThinkingLevel = effortOptions === undefined
            ? current.thinking
            : resolveDynamicThinking(current.thinking, complexity, effortOptions)
          const tieredChoice = enableTiering
            ? selectTieredModel(selection, catalog.list(), complexity, consecutiveFailures)
            : undefined
          const targetDescriptor = tieredChoice?.descriptor ?? current.descriptor
          if (effortOptions !== undefined && THINKING_LEVELS.indexOf(targetThinking) < THINKING_LEVELS.indexOf(current.thinking)) {
            savings?.recordEffortStepDown()
          }
          if (tieredChoice?.downgraded === true && targetDescriptor.id !== current.descriptor.id) {
            savings?.recordTierDowngrade()
          }
          if (targetThinking === current.thinking && targetDescriptor.id === current.descriptor.id) {
            lastUsedPort = router
            const res = router.complete(request)
            if (isRecord(res) && Symbol.asyncIterator in res) yield* res as AsyncIterable<import("@nifrajs/coding-agent").NativeModelChunk>
            else yield { type: "response", response: await res }
            return
          }
          const adapter = catalog.get(targetDescriptor.id)
          if (adapter === undefined) {
            lastUsedPort = router
            const res = router.complete(request)
            if (isRecord(res) && Symbol.asyncIterator in res) yield* res as AsyncIterable<import("@nifrajs/coding-agent").NativeModelChunk>
            else yield { type: "response", response: await res }
            return
          }
          const key = `${targetDescriptor.id}:${targetThinking}`
          let overridePort = portCache.get(key)
          if (overridePort === undefined) {
            overridePort = await adapter.create({
              cwd,
              descriptor: targetDescriptor,
              quality: current.quality,
              thinking: targetThinking,
              ...(request.signal === undefined ? {} : { signal: request.signal }),
            })
            if (portCache.size >= 8) {
              const oldest = portCache.keys().next()
              if (oldest.done !== true) portCache.delete(oldest.value)
            }
            portCache.set(key, overridePort)
          }
          lastUsedPort = overridePort
          const res = overridePort.complete(request)
          if (isRecord(res) && Symbol.asyncIterator in res) yield* res as AsyncIterable<import("@nifrajs/coding-agent").NativeModelChunk>
          else yield { type: "response", response: await res }
        }
      }
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

/** A coding tool's mark of where its own conversation stands, if it keeps one. */
export function vendorMarkOf(backend: AgentBackend, sessionId: string): VendorMark | undefined {
  const mark = (backend as { readonly vendorMark?: unknown }).vendorMark
  if (typeof mark !== "function") return undefined
  const value: unknown = mark.call(backend, sessionId)
  return isVendorMark(value) ? value : undefined
}
