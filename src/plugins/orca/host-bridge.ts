import type { WorkspacePolicy } from "../../workspace/policy.ts"
import { OrcaPluginError } from "./errors.ts"
import type { OrcaPluginStore } from "./store.ts"

export const ORCA_TIER2_ALLOWED_CAPABILITIES = Object.freeze([
  "storage:own",
  "settings:own",
  "workspace:read",
  "agent:read",
  "notifications:show",
] as const)

export type OrcaTier2Capability = (typeof ORCA_TIER2_ALLOWED_CAPABILITIES)[number]

const METHOD_CAPABILITY: Readonly<Record<string, OrcaTier2Capability>> = Object.freeze({
  "storage.get": "storage:own",
  "storage.set": "storage:own",
  "storage.delete": "storage:own",
  "storage.keys": "storage:own",
  "settings.get": "settings:own",
  "settings.all": "settings:own",
  "workspace.info": "workspace:read",
  "workspace.list": "workspace:read",
  "workspace.readFile": "workspace:read",
  "agent.status": "agent:read",
  "agent.session": "agent:read",
  "notifications.show": "notifications:show",
})

const EXPLICITLY_DENIED_PREFIXES = ["workspace.write", "workspace.delete", "terminal.", "agent.launch", "agent.send", "process."]

export interface OrcaHostBridgeContext {
  readonly store: OrcaPluginStore
  readonly workspace: WorkspacePolicy
  readonly sessionSnapshot: () => {
    readonly sessionId: string
    readonly backend: string
    readonly active: boolean
    readonly queued: number
  }
}

export interface OrcaHostCallRequest {
  readonly pluginId: string
  readonly method: string
  readonly params?: Readonly<Record<string, unknown>>
}

const MAX_READ_BYTES = 256 * 1024
const MAX_LIST_ENTRIES = 256
const MAX_KEY_LEN = 128

/** Dispatch a capability-gated Tier 2 `window.orca.host.call(...)` request. */
export async function dispatchOrcaHostCall(
  context: OrcaHostBridgeContext,
  request: OrcaHostCallRequest,
): Promise<unknown> {
  const plugin = await context.store.get(request.pluginId)
  if (plugin === undefined) {
    throw new OrcaPluginError("ORCA_PLUGIN_NOT_FOUND", `Orca plugin '${request.pluginId}' is not installed`)
  }
  if (!plugin.enabled) {
    throw new OrcaPluginError("ORCA_CAPABILITY_DENIED", `Orca plugin '${request.pluginId}' is disabled`)
  }

  const method = request.method
  if (typeof method !== "string" || method.length === 0 || method.length > 64) {
    throw new OrcaPluginError("ORCA_HOST_METHOD_UNSUPPORTED", "host method name is invalid")
  }
  if (EXPLICITLY_DENIED_PREFIXES.some((prefix) => method.startsWith(prefix))) {
    throw new OrcaPluginError("ORCA_CAPABILITY_DENIED", `host method '${method}' is not permitted in Tier 2 sandboxed panels`)
  }

  const requiredCapability = METHOD_CAPABILITY[method]
  if (requiredCapability === undefined) {
    throw new OrcaPluginError("ORCA_HOST_METHOD_UNSUPPORTED", `host method '${method}' is not supported`)
  }
  if (!plugin.manifest.capabilities.includes(requiredCapability)) {
    throw new OrcaPluginError(
      "ORCA_CAPABILITY_DENIED",
      `plugin '${plugin.id}' does not declare required capability '${requiredCapability}'`,
    )
  }

  const params = request.params ?? {}

  switch (method) {
    case "storage.get": {
      const key = requireStorageKey(params.key)
      const data = await context.store.readStorage(plugin.id)
      return { key, value: Object.hasOwn(data, key) ? data[key] : null }
    }
    case "storage.set": {
      const key = requireStorageKey(params.key)
      const data = await context.store.readStorage(plugin.id)
      data[key] = params.value ?? null
      await context.store.writeStorage(plugin.id, data)
      return { key, saved: true }
    }
    case "storage.delete": {
      const key = requireStorageKey(params.key)
      const data = await context.store.readStorage(plugin.id)
      const existed = Object.hasOwn(data, key)
      delete data[key]
      if (existed) await context.store.writeStorage(plugin.id, data)
      return { key, deleted: existed }
    }
    case "storage.keys": {
      const data = await context.store.readStorage(plugin.id)
      return { keys: Object.keys(data).sort() }
    }
    case "settings.get": {
      const key = requireStorageKey(params.key)
      return { key, value: Object.hasOwn(plugin.settings, key) ? plugin.settings[key] : null }
    }
    case "settings.all":
      return { settings: plugin.settings }
    case "workspace.info":
      return { root: context.workspace.root }
    case "workspace.list": {
      const path = typeof params.path === "string" ? params.path : ""
      if (path.startsWith("/") || path.includes("\0") || /[\r\n]/.test(path)) {
        throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", "workspace.list path must be relative")
      }
      const maxDepth = typeof params.maxDepth === "number" && Number.isSafeInteger(params.maxDepth)
        ? Math.max(0, Math.min(4, params.maxDepth))
        : 2
      const entries = await context.workspace.list(path, maxDepth, MAX_LIST_ENTRIES)
      return { path, entries }
    }
    case "workspace.readFile": {
      const path = params.path
      if (typeof path !== "string" || path.length === 0 || path.length > 512 || path.startsWith("/") || path.includes("\0")) {
        throw new OrcaPluginError("ORCA_PLUGIN_PATH_INVALID", "workspace.readFile path must be a relative path")
      }
      const content = await context.workspace.read(path, MAX_READ_BYTES)
      if (content.includes("\0")) {
        throw new OrcaPluginError("ORCA_PLUGIN_INVALID", "binary files cannot be read from sandboxed panels")
      }
      return { path, content, bytes: Buffer.byteLength(content, "utf8") }
    }
    case "agent.status":
    case "agent.session":
      return context.sessionSnapshot()
    case "notifications.show": {
      const title = typeof params.title === "string" ? params.title.slice(0, 120) : plugin.manifest.name
      const body = typeof params.body === "string" ? params.body.slice(0, 500) : ""
      return { shown: true, title, body }
    }
    default:
      throw new OrcaPluginError("ORCA_HOST_METHOD_UNSUPPORTED", `host method '${method}' is not supported`)
  }
}

function requireStorageKey(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_KEY_LEN || /[\0\r\n]/.test(value)) {
    throw new OrcaPluginError("ORCA_PLUGIN_INVALID", "key must be a non-empty string")
  }
  return value
}
