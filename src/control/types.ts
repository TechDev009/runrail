import type { RunrailSessionOptions } from "../session.ts"
import type { RunrailSessionController, RunrailToolConnectionRoute } from "../control.ts"
import type { PluginManager } from "../plugins/manager.ts"
import type { ConnectorRegistry } from "../connectors/registry.ts"
import type { ConnectorSetupStore } from "../connectors/setup.ts"
import type { MultiAgentCoordinator } from "../agents/runner.ts"
import type { ModelMetadataSource } from "../providers/model-list.ts"
import type { HarnessProbeOptions } from "../harness/detect.ts"
import type { ToolLogins } from "../harness/login-terminal.ts"
import type { HarnessStatus } from "../harness/types.ts"
import type { WorkspacePolicy } from "../workspace/policy.ts"
import type { RunrailTerminalBridge } from "../control-terminal.ts"
import type { CheckRuns } from "../check/run.ts"
import type { SetupRuns } from "../setups/runner.ts"
import type { SetupStore } from "../setups/store.ts"
import type { EvalRuns } from "../evals/run.ts"
import type { SuiteStore } from "../evals/suite.ts"
import type { MemoryService } from "../memory/service.ts"
import type { Vapid } from "../push/web-push.ts"
import type { WorkflowRuns } from "../workflows/run.ts"
import type { WorkflowStore, PullRequestRef } from "../workflows/store.ts"
import type { BotRuns } from "../bots/runner.ts"
import type { BotIssueRef } from "../bots/schema.ts"
import type { BotStore } from "../bots/store.ts"
import type { CodeHostStore, GitWorkspace, ThreadWorktrees } from "../git/index.ts"
import type { OrcaPluginStore } from "../plugins/orca/index.ts"
import type { McpOAuth } from "../mcp/oauth.ts"
import type { McpVariableStore } from "../mcp/variables.ts"
import type { LiveFrameHub } from "../live/hub.ts"
import type { ServerScan } from "../background/servers.ts"
import type { BrowserBridge } from "../browser/bridge.ts"
import type { ThreadsBridge } from "../threads/bridge.ts"
import type { ComputerBridge } from "../computer/bridge.ts"
import type { ImageService } from "../images/service.ts"
import type { ConversationBuilder } from "../conversation/index.ts"
import type { ExternalSessionRoots } from "../session/external.ts"
import type { ToolUsageRead, UsageReader, UsageTool } from "../harness/usage-read.ts"
import type { RunrailControlContract } from "../control-contract.ts"

export type TerminalControlCapability = "terminal.describe" | "terminal.create" | "terminal.write" | "terminal.read" | "terminal.resize" | "terminal.close"

export interface RunrailControlRpcServerOptions extends RunrailSessionOptions {
  readonly hostname?: string
  readonly allowRemote?: boolean
  /** PEM certificate and key. Required with `allowRemote`: the bearer token never crosses a network in the clear. */
  readonly tls?: { readonly cert: string; readonly key: string }
  readonly port?: number
  readonly authToken?: string
  readonly maxBodyBytes?: number
  readonly pluginManager?: PluginManager
  readonly connectorRegistry?: ConnectorRegistry
  readonly agentCoordinator?: MultiAgentCoordinator
  /** Optional caller-owned PTY/terminal transport. No process is spawned by the control server. */
  readonly terminalBridge?: RunrailTerminalBridge
  /** Terminal capabilities deliberately disabled by a launch path with no PTY bridge. */
  readonly unavailableTerminalCapabilities?: readonly TerminalControlCapability[]
  readonly nativeStateDir?: string
  readonly nativeProjectId?: string
  readonly nativeOwnerId?: string
  readonly nativeCredentialBroker?: import("../accounts/types.ts").CredentialBroker
  readonly nativeAccountStore?: import("../accounts/types.ts").AccountStore
  /** Directory for account metadata shared by every session on this machine. Defaults to the session's own state. */
  readonly nativeAccountsDir?: string
  /** Where pasted keys and sign-in tokens are kept. Enables `POST /secret`; without it accounts resolve from the environment only. */
  readonly nativeCredentialVault?: import("../auth/vault.ts").CredentialVault
  readonly nativeCredentialRefreshers?: Readonly<Record<string, import("../auth/broker.ts").CredentialRefresher>>
  /** The sign-ins on offer. Defaults to those vendors document for third-party tools. No control method can add or change one. */
  readonly nativeSignInFlows?: readonly import("../auth/signin-types.ts").SignInFlow[]
  readonly nativeShareStore?: import("../share/types.ts").ShareStore
  /** Bundled model facts joined onto each connection's model list. Defaults to the shipped snapshot. */
  readonly modelMetadata?: ModelMetadataSource
  /** Variables `connection.detect` looks at. Defaults to this process's environment; only names are reported. */
  readonly connectionEnvironment?: Readonly<Record<string, string | undefined>>
  /** The home folder `connection.importable` reads other tools' settings from. Defaults to the user's. */
  readonly connectionImportHome?: string
  readonly maxTasks?: number
  readonly maxEventsPerTask?: number
  /** The person's setups file. Defaults to `~/.runrail/setups.json`. */
  readonly setupsPath?: string
  /** Eval results, one folder per project. Defaults to `~/.runrail/evals`. */
  readonly evalsDir?: string
  /** Setup runs in progress, one folder per project, so they continue after a restart. Without it nothing is saved. */
  readonly setupRunsDir?: string
  /** Memory and its sources, shared by every engine. Defaults to `~/.runrail/memory`. */
  readonly memoryDir?: string
  /** Every project's workflows. Defaults to `~/.runrail/workflows.json`. */
  readonly workflowsPath?: string
  /** Local-first bots directory. Defaults to `~/.runrail/bots`. */
  readonly botsDir?: string
  /** Directory for per-thread git worktrees. Defaults to `~/.runrail/worktrees`; must be outside the repository. */
  readonly worktreeRoot?: string
  /**
   * Where a client keeps its threads, one folder each holding `transcript/<id>.jsonl`. Turns on
   * `conversation.peek`, which reads them without touching them.
   */
  readonly threadsDir?: string
  /** Where the Web Push key for phone access is kept. Defaults to `~/.runrail/push`. */
  readonly pushDir?: string
  /** How `push.send` posts; tests pass a stand-in. */
  readonly pushFetch?: typeof fetch
  /** How `usage.read` asks each tool. Defaults to starting the installed tool; tests pass stand-ins. */
  readonly usageReaders?: Partial<Readonly<Record<UsageTool, ToolUsageRead>>>
  /** Where other harnesses keep their local sessions. Defaults to their standard home directories. */
  readonly externalSessionRoots?: ExternalSessionRoots
  /** Which commands `harness.status` asks about installed coding tools. Defaults to the tools' own names on PATH. */
  readonly harnessProbe?: HarnessProbeOptions
  /** The tool connection the starting backend runs as, as `backend.switch { connectionId }` would set it. */
  readonly toolConnection?: RunrailToolConnectionRoute
  /**
   * Lets the agent use the browser preview the desktop shows for this thread. Off unless set.
   * `mcpCommand` starts this program again as `browser-mcp`, the route Claude Code takes.
   */
  readonly browserTools?: { readonly anySite?: boolean; readonly mcpCommand?: readonly string[] }
  /**
   * Lets the agent list, read and message the person's other threads through the desktop.
   * Off unless set. `mcpCommand` starts this program again as `threads-mcp`, for Claude Code.
   */
  readonly threadTools?: { readonly mcpCommand?: readonly string[] }
  /**
   * Lets the agent see and use apps on the person's Mac that they allowed, through the desktop.
   * Off unless set. `mcpCommand` starts this program again as `computer-mcp`, for Claude Code.
   */
  readonly computerTools?: { readonly mcpCommand?: readonly string[] }
  /**
   * Lets the agent make pictures with the image model the person chose from their connections.
   * Off unless set. `mcpCommand` starts this program again as `images-mcp`, for Claude Code.
   */
  readonly imageTools?: { readonly mcpCommand?: readonly string[] }
  /** The `gh` program used for a host the person connected with `codehost.connect`. Defaults to `gh` on PATH; `false` turns it off. */
  readonly githubCli?: string | false
  /** Which built-in connectors are on, as `~/.runrail/connectors.json`. Without it the engine builds no connectors. */
  readonly connectorsFile?: string
  /** `mcpCommand` starts this program again as `connectors-mcp`, the route Claude Code takes to the connectors. */
  readonly connectorTools?: { readonly mcpCommand?: readonly string[] }
  /** `mcpCommand` starts this program again as `mcp-relay`, the route non-native backends take to configured MCP servers. */
  readonly mcpRelayTools?: { readonly mcpCommand?: readonly string[] }
  /** User-scoped Orca plugins store root (defaults to `~/.runrail/orca-plugins`). */
  readonly orcaPluginsUserDir?: string
  /** Custom Orca catalogs config file (defaults to `~/.runrail/orca-catalogs.json`). */
  readonly orcaCatalogsFile?: string
  /** Custom fetch implementation for Orca catalog searches (for tests). */
  readonly orcaCatalogFetch?: typeof fetch
}
export interface RunrailControlRpcServerHandle {
  readonly controller: RunrailSessionController
  readonly contract: RunrailControlContract
  readonly handle: {
    readonly url: string
    readonly token: string
    stop(): Promise<void>
  }
}

export interface ControlServices {
  readonly git: GitWorkspace
  readonly folders: RelatedFolders
  readonly worktrees: ThreadWorktrees
  readonly checks: CheckRuns
  readonly setups: SetupStore
  readonly setupRuns: SetupRuns
  /** Every project's saved setup runs, a folder each. */
  readonly setupRunsDir?: string
  readonly suites: SuiteStore
  readonly evalRuns: EvalRuns
  /** Opened on the first `memory.*` call: an engine that never uses memory never opens its file. */
  readonly memory: { readonly open: () => MemoryService; service?: MemoryService }
  readonly workflows: WorkflowStore
  readonly workflowRuns: WorkflowRuns
  readonly bots: BotStore
  readonly botRuns: BotRuns
  /** Open pull requests in a project's repository, for the PR triggers `workflow.due` and `bot.due` check. */
  readonly pullRequestsFor: (root: string, trigger: "pr-review-requested" | "pr-opened") => Promise<readonly PullRequestRef[]>
  /** Open issues in a project's repository, for the issue trigger `bot.due` checks. */
  readonly issuesFor: (root: string, labels?: readonly string[]) => Promise<readonly BotIssueRef[]>
  readonly live: LiveFrameHub
  readonly conversation: ConversationBuilder
  readonly external: { readonly roots: ExternalSessionRoots; importing: boolean }
  readonly connections: { readonly metadata: ModelMetadataSource; readonly environment: Readonly<Record<string, string | undefined>>; readonly home: string }
  /** The last look at the installed coding tools, kept briefly: each look runs those tools. */
  readonly harnesses: { readonly probe: HarnessProbeOptions; cached?: { readonly at: number; readonly value: Promise<readonly HarnessStatus[]> } }
  /** Closers of the open event streams. A stream never ends by itself, so a stopping server ends them. */
  readonly streams: Set<() => void>
  /** The last look for listening servers, kept briefly: each look runs `ps` and `lsof`. */
  readonly servers: { cached?: { readonly at: number; readonly value: Promise<ServerScan> } }
  readonly browser?: BrowserBridge
  readonly threads?: ThreadsBridge
  readonly computer?: ComputerBridge
  readonly images?: { readonly service: ImageService; readonly endpointToken: string }
  /** The built-in connectors the person turned on, and where that is kept. */
  readonly connectors: { readonly setup?: ConnectorSetupStore; readonly registry?: ConnectorRegistry; readonly endpointToken: string }
  /** Dedicated bearer token for `POST /mcp-tools`, the configured MCP relay route. */
  readonly mcpRelayToken: string
  /** Coding-tool sign-ins running in a terminal the person sees. */
  readonly logins: ToolLogins
  /** Sign-ins to remote MCP servers; present with a credential vault. */
  readonly mcpOAuth?: McpOAuth
  /** Values kept for the variables MCP servers name; present with a credential vault. */
  readonly mcpVariables?: McpVariableStore
  readonly githubCli?: string
  /** `codehosts.json` in the accounts folder, so every engine sharing that folder sees one answer per host. */
  readonly codeHosts: CodeHostStore
  readonly threadsDir?: string
  readonly usage: { readonly reader: UsageReader; readonly cwd: string }
  /** Made on the first `push.*` call: an engine that never pushes never makes a key. */
  readonly push: { readonly dir: string; readonly fetch?: typeof fetch; vapid?: Promise<Vapid> }
  readonly orca: { readonly store: OrcaPluginStore; readonly catalogsFile?: string; readonly fetch?: typeof fetch }
}

export interface RelatedFolders {
  pick(value: unknown): string | undefined
  policy(folder: string): Promise<WorkspacePolicy>
  git(folder: string): GitWorkspace
}
