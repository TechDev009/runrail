export { OrcaPluginError } from "./errors.ts"
export type { OrcaPluginErrorCode } from "./errors.ts"
export {
  ORCA_EXECUTION_PROFILES,
  ORCA_PLUGIN_MANIFEST_FILE,
  ORCA_PLUGIN_MANIFEST_VERSION,
  classifyOrcaPluginCompatibility,
  parseOrcaPluginManifest,
  parseOrcaPluginManifestJson,
  validateOrcaRelativePath,
} from "./manifest.ts"
export type {
  OrcaAgentHarnessContribution,
  OrcaCompatibilityLevel,
  OrcaCompatibilityReport,
  OrcaExecutionProfile,
  OrcaMcpServerContribution,
  OrcaPanelContribution,
  OrcaPluginContributions,
  OrcaPluginManifest,
  OrcaSettingContribution,
  OrcaSyntaxContribution,
  OrcaThemeContribution,
} from "./manifest.ts"
export {
  DEFAULT_ORCA_CATALOGS,
  addOrcaCatalog,
  catalogJsonUrlFor,
  defaultOrcaCatalogsFile,
  listOrcaCatalogs,
  parseOrcaCatalog,
  removeOrcaCatalog,
  searchOrcaCatalogs,
  validateGitHttpsUrl,
} from "./catalog.ts"
export type {
  OrcaCatalogPlugin,
  OrcaCatalogRelease,
  OrcaCatalogSearchResult,
  OrcaCatalogSource,
} from "./catalog.ts"
export {
  orcaHarnessesFromPlugins,
  orcaMcpServersFromPlugins,
  orcaPanelsFromPlugins,
  orcaSyntaxesFromPlugins,
  orcaThemesFromPlugins,
} from "./adapters.ts"
export type {
  InstalledOrcaPluginRecord,
  OrcaPluginHarnessEntry,
  OrcaPluginMcpEntry,
  OrcaPluginPanelEntry,
  OrcaPluginSyntaxEntry,
  OrcaPluginThemeEntry,
} from "./adapters.ts"
export { OrcaPluginStore, computeOrcaContentHash } from "./store.ts"
export type {
  OrcaAssetResult,
  OrcaInstallOptions,
  OrcaInstallSource,
  OrcaInstalledPluginView,
  OrcaPanelLoadResult,
  OrcaPluginStatus,
  OrcaPluginStoreOptions,
} from "./store.ts"
export { ORCA_TIER2_ALLOWED_CAPABILITIES, dispatchOrcaHostCall } from "./host-bridge.ts"
export type { OrcaHostBridgeContext, OrcaHostCallRequest, OrcaTier2Capability } from "./host-bridge.ts"
