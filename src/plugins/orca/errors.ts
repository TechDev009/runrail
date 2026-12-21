export type OrcaPluginErrorCode =
  | "ORCA_MANIFEST_INVALID"
  | "ORCA_CATALOG_INVALID"
  | "ORCA_CATALOG_UNAVAILABLE"
  | "ORCA_PLUGIN_NOT_FOUND"
  | "ORCA_PLUGIN_INVALID"
  | "ORCA_PLUGIN_APPROVAL_REQUIRED"
  | "ORCA_PLUGIN_INTEGRITY_MISMATCH"
  | "ORCA_PLUGIN_PATH_INVALID"
  | "ORCA_PLUGIN_LIMIT"
  | "ORCA_PLUGIN_UNSUPPORTED"
  | "ORCA_CAPABILITY_DENIED"
  | "ORCA_HOST_METHOD_UNSUPPORTED"
  | "ORCA_INSTALL_FAILED"

export class OrcaPluginError extends Error {
  constructor(
    readonly code: OrcaPluginErrorCode,
    reason: string,
  ) {
    super(`Orca plugin: ${reason}`)
    this.name = "OrcaPluginError"
  }
}
