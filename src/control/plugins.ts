import type { RunrailSessionController } from "../control.ts"
import type { PluginManager } from "../plugins/manager.ts"
import { createPiMigrationPlan, PiResourceAdapter } from "../plugins/pi/index.ts"
import { discoverPiExtensions } from "../plugins/pi/extensions.ts"
import { installPiPackage, listInstalledPiPackages, searchPiRegistry, uninstallPiPackage } from "../plugins/pi/registry.ts"
import { addOrcaCatalog, dispatchOrcaHostCall, listOrcaCatalogs, removeOrcaCatalog, searchOrcaCatalogs } from "../plugins/orca/index.ts"
import { ControlRpcError } from "./errors.ts"
import type { ControlServices } from "./types.ts"
import {
  isRecord,
  optionalBoolean,
  optionalString,
  parseOptionalBound,
  parsePermissions,
  parseStringList,
  requireString,
} from "./validators.ts"

export interface PluginDispatchDeps {
  readonly controller: RunrailSessionController
  readonly pluginManager: PluginManager | undefined
  readonly services: ControlServices
  readonly ensureControllerIdle: (controller: RunrailSessionController) => void
  readonly requirePluginManager: (manager: PluginManager | undefined) => PluginManager
}

export function isPluginMethod(method: string): boolean {
  return method.startsWith("plugin.") || method.startsWith("plugins.")
}

export async function dispatchPluginMethod(
  method: string,
  params: Record<string, unknown>,
  deps: PluginDispatchDeps,
): Promise<unknown> {
  const { controller, pluginManager, services, ensureControllerIdle, requirePluginManager } = deps
  switch (method) {
    case "plugin.list":
    case "plugins.list":
      return requirePluginManager(pluginManager).list()
    case "plugin.install":
    case "plugins.install":
      return requirePluginManager(pluginManager).install(requireString(params.source, "source"))
    case "plugin.update":
    case "plugins.update": {
      const manager = requirePluginManager(pluginManager)
      ensureControllerIdle(controller)
      const plugin = await manager.update(
        requireString(params.id, "id"),
        requireString(params.source, "source"),
      )
      return { plugin, session: await controller.refreshSession() }
    }
    case "plugin.rollback":
    case "plugins.rollback": {
      const manager = requirePluginManager(pluginManager)
      ensureControllerIdle(controller)
      const plugin = await manager.rollback(requireString(params.id, "id"))
      return { plugin, session: await controller.refreshSession() }
    }
    case "plugin.remove":
    case "plugins.remove": {
      const manager = requirePluginManager(pluginManager)
      ensureControllerIdle(controller)
      await manager.remove(requireString(params.id, "id"))
      return { removed: true, session: await controller.refreshSession() }
    }
    case "plugin.enable":
    case "plugins.enable":
      return requirePluginManager(pluginManager).setEnabled(requireString(params.id, "id"), true)
    case "plugin.disable":
    case "plugins.disable": {
      const manager = requirePluginManager(pluginManager)
      ensureControllerIdle(controller)
      const plugin = await manager.setEnabled(requireString(params.id, "id"), false)
      return { plugin, session: await controller.refreshSession() }
    }
    case "plugin.activate":
    case "plugins.activate": {
      const manager = requirePluginManager(pluginManager)
      ensureControllerIdle(controller)
      const plugin = await manager.activate(
        requireString(params.id, "id"),
        {
          capabilities: parseStringList(params.capabilities, "capabilities"),
          permissions: parsePermissions(params.permissions),
          allowTrusted: true,
          allowIsolated: true,
        },
        optionalBoolean(params.approvalGranted) ?? false,
      )
      return { plugin, session: await controller.refreshSession() }
    }
    case "plugin.deactivate":
    case "plugins.deactivate": {
      const manager = requirePluginManager(pluginManager)
      ensureControllerIdle(controller)
      const plugin = await manager.deactivate(requireString(params.id, "id"))
      return { plugin, session: await controller.refreshSession() }
    }
    case "plugin.invoke":
    case "plugins.invoke":
      return requirePluginManager(pluginManager).invokeIsolatedTool(
        requireString(params.id, "id"),
        requireString(params.name, "name"),
        params.input,
      )
    case "plugin.configure":
    case "plugins.configure":
      await requirePluginManager(pluginManager).configure(requireString(params.id, "id"), params.config)
      return { configured: true }
    case "plugin.test":
    case "plugins.test": {
      const manager = requirePluginManager(pluginManager)
      return manager.test(requireString(params.id, "id"), {
        capabilities: parseStringList(params.capabilities, "capabilities"),
        permissions: parsePermissions(params.permissions),
        allowTrusted: true,
        allowIsolated: true,
      }, optionalBoolean(params.approvalGranted) ?? false)
    }
    case "plugin.pi.discover": {
      const source = requireString(params.source, "source")
      try {
        const bundle = await new PiResourceAdapter().discover(source)
        return { bundle }
      } catch (error) {
        throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, error instanceof Error ? error.message : "Could not inspect Pi package")
      }
    }
    case "plugin.pi.migrate": {
      const source = requireString(params.source, "source")
      try {
        const bundle = await new PiResourceAdapter().discover(source)
        return { migration: createPiMigrationPlan(bundle) }
      } catch (error) {
        throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, error instanceof Error ? error.message : "Could not plan Pi package migration")
      }
    }
    case "plugin.pi.registry.search": {
      const rawQuery = typeof params.query === "string" ? params.query.trim() : undefined
      const query = rawQuery !== undefined && rawQuery.length > 0 ? rawQuery : undefined
      const size = parseOptionalBound(params.size, 1, 50, "size")
      const from = parseOptionalBound(params.from, 0, 10_000, "from")
      try {
        return await searchPiRegistry({
          ...(query === undefined ? {} : { query }),
          ...(size === undefined ? {} : { size }),
          ...(from === undefined ? {} : { from }),
        })
      } catch (error) {
        throw new ControlRpcError("CONTROL_INVALID_INPUT", 502, error instanceof Error ? error.message : "Could not search Pi package registry")
      }
    }
    case "plugin.pi.registry.install": {
      const source = requireString(params.source, "source")
      const approvalGranted = optionalBoolean(params.approvalGranted) === true
      if (!approvalGranted) {
        throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "approvalGranted must be true to install a remote Pi package")
      }
      ensureControllerIdle(controller)
      try {
        return await installPiPackage({
          workspaceRoot: controller.session.policy.root,
          source,
          approvalGranted: true,
        })
      } catch (error) {
        throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, error instanceof Error ? error.message : "Could not install Pi package")
      }
    }
    case "plugin.pi.registry.uninstall": {
      const source = requireString(params.source, "source")
      const scope = requireString(params.scope, "scope")
      if (scope !== "project" && scope !== "user") {
        throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "scope must be project or user")
      }
      const approvalGranted = optionalBoolean(params.approvalGranted) === true
      if (!approvalGranted) {
        throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "approvalGranted must be true to uninstall a Pi package")
      }
      ensureControllerIdle(controller)
      try {
        return await uninstallPiPackage({
          workspaceRoot: controller.session.policy.root,
          source,
          scope,
          approvalGranted: true,
        })
      } catch (error) {
        throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, error instanceof Error ? error.message : "Could not uninstall Pi package")
      }
    }
    case "plugin.pi.status": {
      const [discovered, installedPackages] = await Promise.all([
        discoverPiExtensions(controller.session.policy.root),
        listInstalledPiPackages(controller.session.policy.root),
      ])
      const host = controller.session.piExtensions
      if (host === undefined) {
        return { available: false, discovered, installedPackages, extensions: [], commands: [], shortcuts: [], tools: [], providers: [], renderers: [], uiContributions: 0, entriesCount: 0 }
      }
      const snapshot = host.snapshot()
      const ui = host.uiSnapshot()
      return {
        available: true,
        revision: host.currentRevision,
        discovered,
        installedPackages,
        extensions: host.extensions.map((extension) => ({ id: extension.id, path: extension.path, active: extension.active })),
        commands: snapshot.commands.map((command) => ({ name: command.name })),
        shortcuts: host.hotkeyRegistry.list().map((binding) => ({ key: binding.key })),
        tools: snapshot.tools.map((tool) => ({
          name: tool.name,
          active: host.isToolActive(tool.name),
        })),
        providers: host.providerRegistrationsSnapshot().map((provider) => ({
          name: provider.name,
          hasAdapter: provider.adapter !== undefined,
        })),
        renderers: host.rendererSnapshot().map((renderer) => ({ id: renderer.id, kind: renderer.kind })),
        uiContributions: snapshot.ui.length,
        ui: {
          ...(ui.title === undefined ? {} : { title: ui.title }),
          ...(ui.theme === undefined ? {} : { theme: ui.theme }),
          ...(ui.workingMessage === undefined ? {} : { workingMessage: ui.workingMessage }),
          ...(ui.header === undefined ? {} : { header: ui.header }),
        },
        entriesCount: host.entriesSnapshot().length,
      }
    }
    case "plugin.pi.activate": {
      const host = controller.session.piExtensions
      if (host === undefined) throw new ControlRpcError("CONTROL_CAPABILITY_UNAVAILABLE", 409, "Pi extensions require the native backend")
      ensureControllerIdle(controller)
      const path = requireString(params.path, "path")
      if (optionalBoolean(params.approvalGranted) !== true) throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "approvalGranted must be true to activate a Pi extension")
      const extension = await host.activate(path, { approvalGranted: true })
      return { extension: { id: extension.id, path: extension.path, active: extension.active }, extensions: host.extensions.map((ext) => ({ id: ext.id, path: ext.path, active: ext.active })), revision: host.currentRevision }
    }
    case "plugin.pi.deactivate": {
      const host = controller.session.piExtensions
      if (host === undefined) throw new ControlRpcError("CONTROL_CAPABILITY_UNAVAILABLE", 409, "Pi extensions require the native backend")
      ensureControllerIdle(controller)
      const id = requireString(params.id, "id")
      const deactivated = await host.deactivate(id)
      return { deactivated, extensions: host.extensions.map((ext) => ({ id: ext.id, path: ext.path, active: ext.active })), revision: host.currentRevision }
    }
    case "plugin.pi.reload": {
      const host = controller.session.piExtensions
      if (host === undefined) throw new ControlRpcError("CONTROL_CAPABILITY_UNAVAILABLE", 409, "Pi extensions require the native backend")
      ensureControllerIdle(controller)
      if (optionalBoolean(params.approvalGranted) !== true) throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "approvalGranted must be true to reload Pi extensions")
      await host.reload()
      return { extensions: host.extensions.map((ext) => ({ id: ext.id, path: ext.path, active: ext.active })), revision: host.currentRevision }
    }
    case "plugin.orca.catalog.list":
      return { catalogs: await listOrcaCatalogs(services.orca.catalogsFile) }
    case "plugin.orca.catalog.add": {
      const url = requireString(params.url, "url")
      const name = optionalString(params.name)
      const ref = optionalString(params.ref)
      const catalog = await addOrcaCatalog({ url, ...(name === undefined ? {} : { name }), ...(ref === undefined ? {} : { ref }) }, services.orca.catalogsFile)
      return { catalog, catalogs: await listOrcaCatalogs(services.orca.catalogsFile) }
    }
    case "plugin.orca.catalog.remove": {
      const id = requireString(params.id, "id")
      const removed = await removeOrcaCatalog(id, services.orca.catalogsFile)
      return { removed, catalogs: await listOrcaCatalogs(services.orca.catalogsFile) }
    }
    case "plugin.orca.catalog.search": {
      const rawQuery = typeof params.query === "string" ? params.query.trim() : undefined
      const query = rawQuery !== undefined && rawQuery.length > 0 ? rawQuery : undefined
      const catalogId = optionalString(params.catalogId)
      const size = parseOptionalBound(params.size, 1, 100, "size")
      const from = parseOptionalBound(params.from, 0, 10_000, "from")
      return await searchOrcaCatalogs({
        ...(query === undefined ? {} : { query }),
        ...(catalogId === undefined ? {} : { catalogId }),
        ...(size === undefined ? {} : { size }),
        ...(from === undefined ? {} : { from }),
        ...(services.orca.catalogsFile === undefined ? {} : { configPath: services.orca.catalogsFile }),
        ...(services.orca.fetch === undefined ? {} : { fetchImpl: services.orca.fetch }),
      })
    }
    case "plugin.orca.status":
      return await services.orca.store.status()
    case "plugin.orca.install": {
      const approvalGranted = optionalBoolean(params.approvalGranted) === true
      const scopeRaw = optionalString(params.scope)
      if (scopeRaw !== undefined && scopeRaw !== "project" && scopeRaw !== "user") {
        throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "scope must be 'project' or 'user'")
      }
      const enable = optionalBoolean(params.enable)
      const sourceObj = isRecord(params.source) ? params.source : undefined
      if (sourceObj === undefined) throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "source is required")
      const kind = optionalString(sourceObj.kind)
      let source: import("../plugins/orca/index.ts").OrcaInstallSource
      if (kind === "local") {
        source = { kind: "local", path: requireString(sourceObj.path, "source.path") }
      } else if (kind === "git") {
        const url = requireString(sourceObj.url, "source.url")
        const ref = optionalString(sourceObj.ref)
        const commit = optionalString(sourceObj.commit)
        const path = optionalString(sourceObj.path)
        const expectedContentHash = optionalString(sourceObj.expectedContentHash)
        source = {
          kind: "git",
          url,
          ...(ref === undefined ? {} : { ref }),
          ...(commit === undefined ? {} : { commit }),
          ...(path === undefined ? {} : { path }),
          ...(expectedContentHash === undefined ? {} : { expectedContentHash }),
        }
      } else {
        throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "source.kind must be 'git' or 'local'")
      }
      const plugin = await services.orca.store.install({
        source,
        ...(scopeRaw === undefined ? {} : { scope: scopeRaw }),
        approvalGranted,
        ...(enable === undefined ? {} : { enable }),
      })
      return { plugin, status: await services.orca.store.status() }
    }
    case "plugin.orca.uninstall": {
      const id = requireString(params.id, "id")
      const scopeRaw = optionalString(params.scope)
      if (scopeRaw !== undefined && scopeRaw !== "project" && scopeRaw !== "user") {
        throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "scope must be 'project' or 'user'")
      }
      const approvalGranted = optionalBoolean(params.approvalGranted) === true
      const result = await services.orca.store.uninstall({
        id,
        ...(scopeRaw === undefined ? {} : { scope: scopeRaw }),
        approvalGranted,
      })
      return { ...result, status: await services.orca.store.status() }
    }
    case "plugin.orca.enable":
    case "plugin.orca.disable": {
      const id = requireString(params.id, "id")
      const enabled = method === "plugin.orca.enable"
      const scopeRaw = optionalString(params.scope)
      if (scopeRaw !== undefined && scopeRaw !== "project" && scopeRaw !== "user") {
        throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "scope must be 'project' or 'user'")
      }
      const approvalGranted = optionalBoolean(params.approvalGranted) === true
      const plugin = await services.orca.store.setEnabled({
        id,
        enabled,
        ...(scopeRaw === undefined ? {} : { scope: scopeRaw }),
        approvalGranted,
      })
      return { plugin, status: await services.orca.store.status() }
    }
    case "plugin.orca.asset": {
      const pluginId = requireString(params.pluginId, "pluginId")
      const path = requireString(params.path, "path")
      return await services.orca.store.readAsset(pluginId, path)
    }
    case "plugin.orca.panel.load": {
      const pluginId = requireString(params.pluginId, "pluginId")
      const panelId = requireString(params.panelId, "panelId")
      return await services.orca.store.loadPanelHtml(pluginId, panelId)
    }
    case "plugin.orca.host.call": {
      const pluginId = requireString(params.pluginId, "pluginId")
      const hostMethod = requireString(params.method, "method")
      const hostParams = isRecord(params.params) ? params.params : undefined
      const result = await dispatchOrcaHostCall(
        {
          store: services.orca.store,
          workspace: controller.session.policy,
          sessionSnapshot: () => {
            const snap = controller.snapshot()
            return { sessionId: snap.sessionId, backend: snap.backend, active: snap.active, queued: snap.queued }
          },
        },
        { pluginId, method: hostMethod, ...(hostParams === undefined ? {} : { params: hostParams }) },
      )
      return { result }
    }
    case "plugin.orca.settings.set": {
      const id = requireString(params.id, "id")
      const key = requireString(params.key, "key")
      const value = params.value
      if (typeof value !== "boolean" && typeof value !== "string" && typeof value !== "number") {
        throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "value must be a boolean, string, or number")
      }
      const scopeRaw = optionalString(params.scope)
      if (scopeRaw !== undefined && scopeRaw !== "project" && scopeRaw !== "user") {
        throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "scope must be 'project' or 'user'")
      }
      const settings = await services.orca.store.setSetting({
        id,
        key,
        value,
        ...(scopeRaw === undefined ? {} : { scope: scopeRaw }),
      })
      return { id, settings }
    }
    default:
      throw new ControlRpcError("CONTROL_UNKNOWN_METHOD", 400, `unknown control method '${method}'`)
  }
}
