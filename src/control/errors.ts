import { BehaviorConfigError } from "../behavior/config.ts"
import { RunrailControlError } from "../control.ts"
import { RunrailSessionError } from "../session.ts"
import { CommandAgentBackendError } from "../backend/command-agent.ts"
import { HttpAgentBackendError } from "../backend/http-agent.ts"
import { PtyAgentBackendError } from "../backend/pty-agent.ts"
import { GitError } from "../git/index.ts"
import { GitHubCliError } from "../git/github-cli.ts"
import { AccountError, ConnectionSettingsError } from "../accounts/index.ts"
import { CredentialStoreError } from "../auth/broker.ts"
import { SignInError } from "../auth/signin-types.ts"
import { ProviderError } from "../providers/errors.ts"
import { ToolLoginError } from "../harness/login-terminal.ts"
import { ShareError } from "../share/index.ts"
import { NativeContractError } from "../native/errors.ts"
import { OrcaPluginError } from "../plugins/orca/index.ts"

export class ControlRpcError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    reason: string,
  ) {
    super(reason)
    this.name = "ControlRpcError"
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function invalid(message: string): never {
  throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, message)
}

export function errorStatus(error: unknown): number {
  if (error instanceof ControlRpcError) return error.status
  if (error instanceof BehaviorConfigError) return 400
  if (error instanceof GitError) return error.status
  if (error instanceof RunrailControlError) return 409
  if (error instanceof RunrailSessionError) return error.code === "SESSION_ANSWERS_INVALID" ? 400 : error.code === "SESSION_COMPACT_UNSUPPORTED" ? 501 : error.code === "SESSION_COMPACT_FAILED" || error.code === "SESSION_COMPACT_INVALID" ? 502 : 409
  if (error instanceof NativeContractError) {
    if (error.code === "NATIVE_NOT_FOUND") return 404
    if (error.code === "NATIVE_AUTH_REQUIRED") return 403
    if (error.code === "NATIVE_LIMIT") return 413
    if (error.code === "NATIVE_INVALID" || error.code === "NATIVE_UNSUPPORTED_VERSION") return 400
    if (error.code === "NATIVE_STATE_CONFLICT" || error.code === "NATIVE_IDEMPOTENCY_CONFLICT" || error.code === "NATIVE_CURSOR_EXPIRED" || error.code === "NATIVE_CANCELLED") return 409
  }
  if (error instanceof CredentialStoreError) return 503
  if (error instanceof SignInError) {
    if (error.code === "AUTH_LOGIN_NOT_FOUND" || error.code === "AUTH_FLOW_UNKNOWN") return 404
    if (error.code === "AUTH_INVALID" || error.code === "AUTH_INPUT_INVALID" || error.code === "AUTH_STATE_MISMATCH") return 400
    if (error.code === "AUTH_STORE_FAILED") return 503
    return 409
  }
  if (error instanceof ProviderError) {
    // Never 401: clients read that as a bad control token, not a bad provider key.
    if (error.code === "PROVIDER_INVALID" || error.code === "PROVIDER_ENDPOINT_DENIED" || error.code === "PROVIDER_CONTENT_UNSUPPORTED") return 400
    if (error.code === "PROVIDER_CREDENTIALS" || error.code === "PROVIDER_AUTH_FAILED" || error.code === "PROVIDER_CALLER_OWNED" || error.code === "PROVIDER_CANCELLED") return 409
    if (error.code === "PROVIDER_RATE_LIMITED") return 429
    if (error.code === "PROVIDER_TIMEOUT") return 504
    return 502
  }
  if (error instanceof ToolLoginError) {
    if (error.code === "TOOL_LOGIN_NOT_FOUND") return 404
    if (error.code === "TOOL_LOGIN_LIMIT") return 429
    if (error.code === "TOOL_LOGIN_UNAVAILABLE") return 501
    return 409
  }
  if (error instanceof ConnectionSettingsError) {
    if (error.code === "CONNECTION_NOT_FOUND") return 404
    if (error.code === "CONNECTION_INVALID" || error.code === "CONNECTION_MODELS_EMPTY" || error.code === "CONNECTION_MODEL_NOT_CHOSEN" || error.code === "CONNECTION_AUTH_UNSUPPORTED") return 400
    if (error.code === "CONNECTION_LIMIT") return 413
    return 409
  }
  if (error instanceof AccountError) {
    if (error.code === "ACCOUNT_NOT_FOUND") return 404
    if (error.code === "ACCOUNT_INVALID") return 400
    if (error.code === "ACCOUNT_LIMIT") return 413
    return 409
  }
  if (error instanceof ShareError) {
    if (error.code === "SHARE_NOT_FOUND") return 404
    if (error.code === "SHARE_INVALID") return 400
    if (error.code === "SHARE_LIMIT") return 413
    if (error.code === "SHARE_ACCESS_DENIED") return 403
    return 409
  }
  if (error instanceof OrcaPluginError) {
    if (error.code === "ORCA_PLUGIN_NOT_FOUND") return 404
    if (error.code === "ORCA_CAPABILITY_DENIED" || error.code === "ORCA_PLUGIN_APPROVAL_REQUIRED") return 403
    if (error.code === "ORCA_PLUGIN_LIMIT") return 413
    if (error.code === "ORCA_CATALOG_UNAVAILABLE" || error.code === "ORCA_INSTALL_FAILED") return 502
    return 400
  }
  return 500
}

export function publicError(error: unknown): { readonly code: string; readonly message: string } {
  if (error instanceof ControlRpcError)
    return { code: error.code, message: error.message.slice(0, 512) }
  if (error instanceof GitError)
    return { code: `CONTROL_${error.code}`, message: error.message.slice(0, 512) }
  if (error instanceof RunrailSessionError) return { code: error.code, message: error.message.slice(0, 512) }
  if (error instanceof OrcaPluginError) return { code: error.code, message: error.message.slice(0, 512) }
  // A coding tool's backend words its own failures (Codex refusing a request, a tool that exited, a remote agent's answer).
  if (error instanceof CommandAgentBackendError || error instanceof PtyAgentBackendError || error instanceof HttpAgentBackendError) return { code: error.code, message: error.reason.slice(0, 512) }
  // The vault code tells a client why the store failed (locked, timed out, unsafe permissions).
  if (error instanceof CredentialStoreError) return { code: "CONTROL_CREDENTIAL_STORE_FAILED", message: error.vaultCode }
  // The code says what went wrong; nothing the vendor or the user sent is repeated.
  if (error instanceof SignInError) return { code: error.code, message: "sign-in failed" }
  if (isRecord(error) && typeof error.code === "string" && /^[A-Z][A-Z0-9_.-]{0,127}$/.test(error.code))
    return { code: error.code, message: "control operation failed" }
  return { code: "CONTROL_OPERATION_FAILED", message: "control operation failed" }
}

export async function fromCli<T>(doing: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (error) {
    if (!(error instanceof GitHubCliError)) throw error
    switch (error.failure) {
      case "unavailable":
        throw new ControlRpcError("CONTROL_PR_UNAVAILABLE", 501, "the GitHub CLI (gh) could not be started")
      case "credentials":
        throw new ControlRpcError("CONTROL_PR_CREDENTIALS", 501, "sign in to the GitHub CLI with gh auth login first")
      case "scope":
        throw new ControlRpcError("CONTROL_PR_SCOPE_MISSING", 403, "the GitHub CLI sign-in lacks the read:org scope; run gh auth refresh -s read:org")
      case "not-found":
        throw new ControlRpcError("CONTROL_PR_NOT_FOUND", 404, "the repository or pull request was not found, or this sign-in cannot see it")
      case "rate-limited":
        throw new ControlRpcError("CONTROL_PR_RATE_LIMITED", 429, "github rate limit reached")
      case "timeout":
        throw new ControlRpcError("CONTROL_PR_TIMEOUT", 504, "github request timed out")
      case "failed":
        throw new ControlRpcError("CONTROL_PR_FAILED", 502, `the GitHub CLI could not ${doing}`)
    }
  }
}
