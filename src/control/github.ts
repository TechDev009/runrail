import { realpath, stat } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { filteredEnvironment } from "../workspace/policy.ts"
import { ConnectorError, type ConnectorRegistry } from "../connectors/registry.ts"
import { CodeHostError, GitError, GitWorkspace, knownHostService, outsideWorkTree, parseBranchName, parseCodeHost, parseGitService, parseRemoteName, parseWorktreeId, type GitRemote } from "../git/index.ts"
import { failedChecksWithCli, listTeamsWithCli, mergePullRequestWithCli, postReviewWithCli, pullRequestDiffWithCli, REVIEW_QUERY_MAX_CHARS, REVIEW_SEARCH_MAX, searchIssuesWithCli, searchPullRequestsWithCli, viewPullRequestWithCli, type ReviewComment, type ReviewTeam } from "../git/github-reviews.ts"
import { GITHUB_CLI_MAX_ASSIGNEES, GITHUB_CLI_MAX_ISSUES, GITHUB_CLI_MAX_LABELS, GITHUB_CLI_MAX_PULL_REQUESTS, commentIssueWithCli, createIssueWithCli, createPullRequestWithCli, editIssueWithCli, issueWithCli, listAssigneesWithCli, listIssuesWithCli, listLabelsWithCli, gitHubCliLogin, listPullRequestsWithCli, pullRequestFromRest, pullRequestsForBranchWithCli, setIssueStateWithCli } from "../git/github-cli.ts"
import { WorktreeScriptError, readWorktreeScripts, runWorktreeScript } from "../worktree/scripts.ts"
import { parseContact, parseMessage, parseSubscription, PushError, sendPush, vapidKeys } from "../push/web-push.ts"
import { ControlRpcError, fromCli, invalid } from "./errors.ts"
import type { ControlServices } from "./types.ts"
import { optionalBoolean, parseOptionalBound, parseScalarEnum, parseStringList, requireBoundedString } from "./validators.ts"

const GITHUB_CONNECTOR_ID = "github"
const GITHUB_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/
const SERVICE_NAMES: Readonly<Record<string, string>> = Object.freeze({ gitlab: "GitLab", bitbucket: "Bitbucket" })

function githubAction(registry: ConnectorRegistry | undefined, action: string): ConnectorRegistry | undefined {
  if (registry === undefined || registry.get(GITHUB_CONNECTOR_ID) === undefined) return undefined
  return registry.actions(GITHUB_CONNECTOR_ID).some((candidate) => candidate.name === action) ? registry : undefined
}

interface GitHubRepository {
  readonly remote: string
  readonly owner: string
  readonly repo: string
  readonly host?: string
  readonly service?: GitRemote["service"]
  readonly serviceFrom?: GitRemote["serviceFrom"]
}

interface PullRequestTarget extends GitHubRepository {
  readonly head: string
  /** Who owns the pushed head: the fork's owner when pull requests live on `upstream`. */
  readonly headOwner: string
  readonly pushRemote: string
}

type PullRequestRoute =
  | { readonly kind: "connector"; readonly registry: ConnectorRegistry }
  | { readonly kind: "gh"; readonly command: string }

/**
 * Who answers a pull request call: a registered `github` connector (the embedder's choice), else
 * the person's own `gh` when they connected the remote's host, else nobody. `gh` is never used
 * just because it is installed.
 */
async function pullRequestRoute(services: ControlServices, registry: ConnectorRegistry | undefined, action: string, target: GitHubRepository): Promise<PullRequestRoute> {
  refuseOtherService(target)
  const connector = githubAction(registry, action)
  if (connector !== undefined) return { kind: "connector", registry: connector }
  const host = target.host ?? "github.com"
  if ((await services.codeHosts.connection(host)) === undefined) throw new ControlRpcError("CONTROL_PR_NOT_CONNECTED", 501, `GitHub is not connected for ${host}`)
  if (services.githubCli === undefined) throw new ControlRpcError("CONTROL_PR_UNAVAILABLE", 501, "install the GitHub CLI (gh) to use the GitHub connection")
  return { kind: "gh", command: services.githubCli }
}

/** Pull requests are GitHub's until other services get connectors; a guessed service is never refused. */
function refuseOtherService(target: Pick<GitHubRepository, "service" | "serviceFrom">): void {
  const name = target.service === undefined ? undefined : SERVICE_NAMES[target.service]
  if (name !== undefined && (target.serviceFrom === "host" || target.serviceFrom === "user"))
    throw new ControlRpcError("CONTROL_PR_UNAVAILABLE", 501, `pull requests for ${name} need a ${name} connector`)
}

/** The branch's upstream remote, else `origin`, else the only remote. */
function pushRemoteOf(remotes: readonly GitRemote[], upstream: string | undefined): GitRemote | undefined {
  const tracking = upstream === undefined ? undefined : remotes.filter((entry) => upstream.startsWith(`${entry.name}/`)).sort((a, b) => b.name.length - a.name.length)[0]
  return tracking ?? remotes.find((entry) => entry.name === "origin") ?? (remotes.length === 1 ? remotes[0] : undefined)
}

/** Resolves the GitHub repository from params, else the push remote, or `upstream` when the push remote is someone's fork of it. */
async function githubRepository(git: GitWorkspace, params: Record<string, unknown>, push?: GitRemote): Promise<GitHubRepository> {
  const remotes = await git.remotes()
  const requested = parseRemoteName(params.remote)
  const fallback = push ?? pushRemoteOf(remotes, undefined)
  const upstream = remotes.find((entry) => entry.name === "upstream")
  const fork = fallback !== undefined && upstream !== undefined && upstream !== fallback && upstream.owner !== undefined && upstream.repo !== undefined
    && upstream.host === fallback.host && fallback.owner !== undefined && upstream.owner.toLowerCase() !== fallback.owner.toLowerCase()
  const remote: GitRemote | undefined = requested !== undefined ? remotes.find((entry) => entry.name === requested) : fork ? upstream : fallback
  if (remote === undefined) throw new GitError("GIT_NOT_FOUND", "remote is not configured")
  refuseOtherService(remote)
  const owner = params.owner === undefined ? remote.owner : githubSegment(params.owner, "owner")
  const repo = params.repo === undefined ? remote.repo : githubSegment(params.repo, "repo")
  if (owner === undefined || repo === undefined)
    throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "remote is not an owner/repo URL; pass owner and repo")
  return {
    remote: remote.name,
    owner,
    repo,
    ...(remote.host === undefined || remote.host === "local" ? {} : { host: remote.host }),
    ...(remote.service === undefined ? {} : { service: remote.service }),
    ...(remote.serviceFrom === undefined ? {} : { serviceFrom: remote.serviceFrom }),
  }
}

/** The repository, and the head branch from params or HEAD, with the owner and remote it is pushed to. */
async function pullRequestTarget(git: GitWorkspace, params: Record<string, unknown>): Promise<PullRequestTarget> {
  const status = await git.status(1)
  const head = parseBranchName(params.head) ?? status.branch
  if (head === undefined) throw new GitError("GIT_CONFLICT", "check out a branch before opening a pull request")
  parseBranchName(head)
  const push = pushRemoteOf(await git.remotes(), status.upstream)
  const repository = await githubRepository(git, params, push)
  const forked = push !== undefined && push.name !== repository.remote && push.owner !== undefined && push.host === repository.host
  return { ...repository, head, headOwner: forked ? push.owner ?? repository.owner : repository.owner, pushRemote: forked ? push.name : repository.remote }
}

function githubSegment(value: unknown, name: string): string {
  if (typeof value !== "string" || !GITHUB_SEGMENT.test(value)) throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, `${name} is invalid`)
  return value
}

function cliTarget(command: string, cwd: string, target: GitHubRepository) {
  return { command, cwd, owner: target.owner, repo: target.repo, ...(target.host === undefined ? {} : { host: target.host }) }
}

/**
 * Opens a pull request through the connector or the connected `gh`. `confirm: true` is the user's
 * approval for this single write; the head branch must already be pushed.
 */
export async function createPullRequest(services: ControlServices, registry: ConnectorRegistry | undefined, cwd: string, params: Record<string, unknown>): Promise<unknown> {
  if (params.confirm !== true) throw new ControlRpcError("CONTROL_CONFIRMATION_REQUIRED", 428, "confirm must be true to open a pull request")
  const target = await pullRequestTarget(services.git, params)
  const base = parseBranchName(params.base)
  if (base === undefined) throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "base is required")
  if (base === target.head && target.headOwner === target.owner) throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "base and head must differ")
  const title = params.title
  if (typeof title !== "string" || title.trim().length === 0 || title.length > 256 || /[\r\n\0]/.test(title))
    throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "title must be one line of 1 to 256 characters")
  const body = params.body
  if (body !== undefined && (typeof body !== "string" || body.length > 65_536 || body.includes("\0")))
    throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "body must be text up to 65536 characters")
  const draft = optionalBoolean(params.draft)
  const route = await pullRequestRoute(services, registry, "createPullRequest", target)
  const pushed = await services.git.remoteBranch(target.pushRemote, target.head)
  if (pushed === undefined) throw new GitError("GIT_CONFLICT", "push the branch before opening a pull request")
  const where = { owner: target.owner, repo: target.repo, remote: target.remote, pushedCommit: pushed }
  if (route.kind === "gh") {
    const opened = await fromCli("open the pull request", () => createPullRequestWithCli({ ...cliTarget(route.command, cwd, target), head: target.head, headOwner: target.headOwner, base, title, ...(body === undefined ? {} : { body }), ...(draft === undefined ? {} : { draft }) }))
    const read = await pullRequestsForBranchWithCli({ ...cliTarget(route.command, cwd, target), head: target.head, headOwner: target.headOwner, limit: 10 }).catch(() => [])
    const found = read.find((entry) => entry.number === opened.number)
    return { ...(found ?? { number: opened.number, url: opened.url, state: "open", draft: draft === true, merged: false, title, head: target.head, base }), ...where }
  }
  const result = await invokeGitHub(route.registry, "createPullRequest", {
    owner: target.owner,
    repo: target.repo,
    head: target.headOwner === target.owner ? target.head : `${target.headOwner}:${target.head}`,
    base,
    title,
    ...(body === undefined ? {} : { body }),
    ...(draft === undefined ? {} : { draft }),
  }, cwd, ["connector.write"])
  const summary = pullRequestFromRest(result)
  if (summary === undefined) throw new ControlRpcError("CONTROL_PR_FAILED", 502, "github returned an unexpected pull request response")
  return { ...summary, ...where }
}

/** Up to 10 pull requests whose head is the branch, newest first, so a thread can show its PR state. */
export async function pullRequestStatus(services: ControlServices, registry: ConnectorRegistry | undefined, cwd: string, params: Record<string, unknown>): Promise<unknown> {
  const state = parseScalarEnum(params.state, ["open", "closed", "all"] as const, "state") ?? "all"
  const target = await pullRequestTarget(services.git, params)
  const route = await pullRequestRoute(services, registry, "listPullRequests", target)
  const base = { owner: target.owner, repo: target.repo, remote: target.remote, head: target.head }
  if (route.kind === "gh")
    return { ...base, source: "gh", pullRequests: await fromCli("read pull requests", () => pullRequestsForBranchWithCli({ ...cliTarget(route.command, cwd, target), head: target.head, headOwner: target.headOwner, state, limit: 10 })) }
  const result = await invokeGitHub(route.registry, "listPullRequests", { owner: target.owner, repo: target.repo, head: `${target.headOwner}:${target.head}`, state, limit: 10 }, cwd, ["connector.read"])
  const pullRequests = Array.isArray(result) ? result.slice(0, 10).map(pullRequestFromRest).filter((entry) => entry !== undefined) : []
  return { ...base, source: "connector", pullRequests }
}

/**
 * `worktree.scripts` reads the project's `.runrail/worktree.json` and answers the scripts with the
 * hash a person approves. `worktree.script.run { id, kind, approvedHash }` runs a setup or archive
 * script in that worktree, and only when the hash still matches: the engine keeps no approvals.
 */
export async function worktreeScripts(services: ControlServices, root: string, method: "worktree.scripts" | "worktree.script.run", params: Record<string, unknown>): Promise<unknown> {
  try {
    if (method === "worktree.scripts") return await readWorktreeScripts(root)
    const id = parseWorktreeId(params.id)
    const worktree = (await services.worktrees.list()).find((entry) => entry.id === id)
    if (worktree === undefined) throw new ControlRpcError("CONTROL_NOT_FOUND", 404, "worktree was not found")
    const kind = params.kind
    if (kind !== "setup" && kind !== "archive") throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "kind must be setup or archive")
    const timeoutMs = parseOptionalBound(params.timeoutMs, 1_000, 1_800_000, "timeoutMs")
    return await runWorktreeScript({ kind, root, worktree, approvedHash: params.approvedHash, ...(timeoutMs === undefined ? {} : { timeoutMs }) })
  } catch (error) {
    if (!(error instanceof WorktreeScriptError)) throw error
    if (error.code === "SCRIPTS_NOT_APPROVED") throw new ControlRpcError("CONTROL_CONFIRMATION_REQUIRED", 428, error.message)
    throw new ControlRpcError(error.code === "SCRIPTS_NOT_FOUND" ? "CONTROL_NOT_FOUND" : "CONTROL_INVALID_INPUT", error.code === "SCRIPTS_NOT_FOUND" ? 404 : 400, error.message)
  }
}

async function resolveIssueCli(services: ControlServices, cwd: string, params: Record<string, unknown>) {
  const target = await githubRepository(services.git, params)
  refuseOtherService(target)
  const host = target.host ?? "github.com"
  if ((await services.codeHosts.connection(host)) === undefined) throw new ControlRpcError("CONTROL_PR_NOT_CONNECTED", 501, `GitHub is not connected for ${host}`)
  if (services.githubCli === undefined) throw new ControlRpcError("CONTROL_PR_UNAVAILABLE", 501, "install the GitHub CLI (gh) to use GitHub issues")
  return { base: { owner: target.owner, repo: target.repo, remote: target.remote }, cli: cliTarget(services.githubCli, cwd, target) }
}

/** Issues list, one issue with body/comments, or repo labels/assignees. GitHub through the person's own `gh` only. */
export async function readIssues(services: ControlServices, cwd: string, method: "git.issue.list" | "git.issue.view" | "git.issue.meta", params: Record<string, unknown>): Promise<unknown> {
  const { base, cli } = await resolveIssueCli(services, cwd, params)
  if (method === "git.issue.meta") {
    const [labels, assignees] = await Promise.all([
      fromCli("list labels", () => listLabelsWithCli({ ...cli, limit: GITHUB_CLI_MAX_LABELS })),
      fromCli("list assignees", () => listAssigneesWithCli({ ...cli, limit: GITHUB_CLI_MAX_ASSIGNEES })),
    ])
    return { ...base, source: "gh", labels, assignees }
  }
  if (method === "git.issue.list") {
    const limit = parseOptionalBound(params.limit, 1, GITHUB_CLI_MAX_ISSUES, "limit") ?? 30
    const state = parseScalarEnum(params.state, ["open", "closed", "all"] as const, "state")
    const labels = params.labels === undefined ? undefined : parseStringList(params.labels, "labels").slice(0, 20)
    const assignee = params.assignee === undefined ? undefined : requireBoundedString(params.assignee, "assignee", 64)
    const search = params.search === undefined ? undefined : requireBoundedString(params.search, "search", 256)
    return { ...base, source: "gh", issues: await fromCli("list issues", () => listIssuesWithCli({ ...cli, limit, ...(state === undefined ? {} : { state }), ...(labels === undefined ? {} : { labels }), ...(assignee === undefined ? {} : { assignee }), ...(search === undefined ? {} : { search }) })) }
  }
  const number = parseOptionalBound(params.number, 1, 1_000_000_000, "number")
  if (number === undefined) throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "number is required")
  const issue = await fromCli("read the issue", () => issueWithCli({ ...cli, number }))
  if (issue === undefined) throw new ControlRpcError("CONTROL_PR_FAILED", 502, "the GitHub CLI could not read the issue")
  return { ...base, source: "gh", issue }
}

/** Issue write actions (create, edit, comment, close/reopen). Every write requires `confirm: true`. */
export async function writeIssues(services: ControlServices, cwd: string, method: "git.issue.create" | "git.issue.edit" | "git.issue.comment" | "git.issue.setState", params: Record<string, unknown>): Promise<unknown> {
  if (params.confirm !== true) throw new ControlRpcError("CONTROL_CONFIRMATION_REQUIRED", 428, "confirm must be true to write to GitHub")
  const { base, cli } = await resolveIssueCli(services, cwd, params)
  if (method === "git.issue.create") {
    const title = requireBoundedString(params.title, "title", 256)
    const body = params.body === undefined ? undefined : typeof params.body === "string" && params.body.length <= 32_768 && !params.body.includes("\0") ? params.body : invalid("body must be text up to 32768 characters")
    const labels = params.labels === undefined ? undefined : parseStringList(params.labels, "labels").slice(0, 20)
    const assignees = params.assignees === undefined ? undefined : parseStringList(params.assignees, "assignees").slice(0, 20)
    const created = await fromCli("create the issue", () => createIssueWithCli({ ...cli, title, ...(body === undefined ? {} : { body }), ...(labels === undefined ? {} : { labels }), ...(assignees === undefined ? {} : { assignees }) }))
    return { ...base, source: "gh", ...created }
  }
  const number = parseOptionalBound(params.number, 1, 1_000_000_000, "number")
  if (number === undefined) throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "number is required")
  if (method === "git.issue.comment") {
    const body = typeof params.body === "string" && params.body.trim().length > 0 && params.body.length <= 32_768 && !params.body.includes("\0") ? params.body : invalid("body must be text up to 32768 characters")
    return { ...base, source: "gh", ...(await fromCli("comment on the issue", () => commentIssueWithCli({ ...cli, number, body }))) }
  }
  if (method === "git.issue.setState") {
    const state = parseScalarEnum(params.state, ["open", "closed"] as const, "state") ?? invalid("state must be open or closed")
    const reason = parseScalarEnum(params.reason, ["completed", "not planned"] as const, "reason")
    await fromCli(state === "closed" ? "close the issue" : "reopen the issue", () => setIssueStateWithCli({ ...cli, number, state, ...(reason === undefined ? {} : { reason }) }))
    return { ...base, source: "gh", number, state }
  }
  const title = params.title === undefined ? undefined : requireBoundedString(params.title, "title", 256)
  const body = params.body === undefined ? undefined : typeof params.body === "string" && params.body.length <= 32_768 && !params.body.includes("\0") ? params.body : invalid("body must be text up to 32768 characters")
  const addLabels = params.addLabels === undefined ? undefined : parseStringList(params.addLabels, "addLabels").slice(0, 20)
  const removeLabels = params.removeLabels === undefined ? undefined : parseStringList(params.removeLabels, "removeLabels").slice(0, 20)
  const addAssignees = params.addAssignees === undefined ? undefined : parseStringList(params.addAssignees, "addAssignees").slice(0, 20)
  const removeAssignees = params.removeAssignees === undefined ? undefined : parseStringList(params.removeAssignees, "removeAssignees").slice(0, 20)
  await fromCli("edit the issue", () => editIssueWithCli({ ...cli, number, ...(title === undefined ? {} : { title }), ...(body === undefined ? {} : { body }), ...(addLabels === undefined ? {} : { addLabels }), ...(removeLabels === undefined ? {} : { removeLabels }), ...(addAssignees === undefined ? {} : { addAssignees }), ...(removeAssignees === undefined ? {} : { removeAssignees }) }))
  return { ...base, source: "gh", number }
}

/** Lists open pull requests to start a worktree from. */
export async function listPullRequests(services: ControlServices, registry: ConnectorRegistry | undefined, cwd: string, params: Record<string, unknown>): Promise<unknown> {
  const limit = parseOptionalBound(params.limit, 1, GITHUB_CLI_MAX_PULL_REQUESTS, "limit") ?? 30
  const target = await githubRepository(services.git, params)
  const route = await pullRequestRoute(services, registry, "listPullRequests", target)
  const base = { owner: target.owner, repo: target.repo, remote: target.remote }
  if (route.kind === "gh") return { ...base, source: "gh", pullRequests: await fromCli("list pull requests", () => listPullRequestsWithCli({ ...cliTarget(route.command, cwd, target), limit })) }
  const result = await invokeGitHub(route.registry, "listPullRequests", { owner: target.owner, repo: target.repo, state: "open", limit }, cwd, ["connector.read"])
  const pullRequests = Array.isArray(result) ? result.slice(0, limit).map(pullRequestFromRest).filter((entry) => entry !== undefined) : []
  return { ...base, source: "connector", pullRequests }
}

/**
 * The Reviews inbox: the person's pull requests in every repository, read through their own `gh`
 * once they connected the host. No project is needed, so the app-wide engine answers these.
 */
export async function reviewInbox(services: ControlServices, method: string, params: Record<string, unknown>, cwd: string): Promise<unknown> {
  let host: string
  try {
    host = params.host === undefined ? "github.com" : parseCodeHost(params.host)
  } catch (error) {
    if (error instanceof CodeHostError) throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, error.message)
    throw error
  }
  const pullRequest = (): { readonly owner: string; readonly repo: string; readonly number: number } => ({
    owner: githubSegment(params.owner, "owner"),
    repo: githubSegment(params.repo, "repo"),
    number: parseOptionalBound(params.number, 1, 1_000_000_000, "number") ?? invalid("number is required"),
  })
  // Inputs, and the person's confirmation for a write, are checked before anything is asked of the host or gh.
  const write = method === "git.pr.review.post" || method === "git.pr.merge"
  if (write && params.confirm !== true) throw new ControlRpcError("CONTROL_CONFIRMATION_REQUIRED", 428, "confirm must be true to write to GitHub")
  const read = method === "git.issue.search" ? issueSearchInput(params) : method === "git.pr.search" ? searchInput(params) : method === "git.pr.teams" ? undefined : pullRequest()
  const path = method === "git.pr.diff" && params.path !== undefined ? diffPath(params.path) : undefined
  const review = method === "git.pr.review.post" ? reviewInput(params) : undefined
  const merge = method === "git.pr.merge" ? mergeInput(params) : undefined
  await refuseOtherHost(services, host)
  if ((await services.codeHosts.connection(host)) === undefined) throw new ControlRpcError("CONTROL_PR_NOT_CONNECTED", 501, `GitHub is not connected for ${host}`)
  if (services.githubCli === undefined) throw new ControlRpcError("CONTROL_PR_UNAVAILABLE", 501, "install the GitHub CLI (gh) to use the GitHub connection")
  const target = { command: services.githubCli, cwd, ...(host === "github.com" ? {} : { host }) }
  switch (method) {
    case "git.issue.search": {
      const search = read as ReturnType<typeof issueSearchInput>
      return { host, ...(await fromCli("search issues", () => searchIssuesWithCli({ ...target, ...search }))) }
    }
    case "git.pr.search": {
      const search = read as ReturnType<typeof searchInput>
      return { host, group: search.group, ...(await fromCli("search pull requests", () => searchPullRequestsWithCli({ ...target, ...search }))) }
    }
    case "git.pr.teams":
      return { host, teams: await fromCli("list your teams", () => listTeamsWithCli(target)) }
    case "git.pr.view":
      return fromCli("read the pull request", () => viewPullRequestWithCli({ ...target, ...(read as ReturnType<typeof pullRequest>) }))
    case "git.pr.diff":
      return fromCli("read the pull request's changes", () => pullRequestDiffWithCli({ ...target, ...(read as ReturnType<typeof pullRequest>), ...(path === undefined ? {} : { path }) }))
    case "git.pr.review.post":
      return { host, ...(await fromCli("post the review", () => postReviewWithCli({ ...target, ...(read as ReturnType<typeof pullRequest>), ...(review as ReturnType<typeof reviewInput>) }))) }
    case "git.pr.checks.logs":
      return { host, ...(await fromCli("read the failing checks", () => failedChecksWithCli({ ...target, ...(read as ReturnType<typeof pullRequest>) }))) }
    default: {
      const where = read as ReturnType<typeof pullRequest>
      const wanted = merge as ReturnType<typeof mergeInput>
      // Refused here, in Runrail's words, before GitHub is asked to merge.
      const current = await fromCli("read the pull request", () => viewPullRequestWithCli({ ...target, ...where }))
      if (current.state !== "open") throw new ControlRpcError("CONTROL_PR_MERGE_REFUSED", 409, `the pull request is ${current.state}`)
      if (current.draft) throw new ControlRpcError("CONTROL_PR_MERGE_REFUSED", 409, "the pull request is a draft")
      if (!current.mergeMethods.includes(wanted.method)) throw new ControlRpcError("CONTROL_PR_MERGE_REFUSED", 409, `the repository does not allow ${wanted.method} merges`)
      if (current.headCommit !== wanted.headCommit) throw new ControlRpcError("CONTROL_PR_HEAD_MOVED", 409, "the pull request changed since it was read; read it again before merging")
      await fromCli(wanted.auto ? "turn on auto-merge" : "merge the pull request", () => mergePullRequestWithCli({ ...target, ...where, ...wanted }))
      return { host, merged: !wanted.auto, ...(wanted.auto ? { auto: true } : {}), method: wanted.method, ...(current.url === undefined ? {} : { url: current.url }) }
    }
  }
}


const MAX_REVIEW_COMMENTS = 50
const COMMIT = /^[0-9a-f]{40}$/

function reviewInput(params: Record<string, unknown>): { readonly commit: string; readonly body: string; readonly comments: readonly ReviewComment[] } {
  if (typeof params.commit !== "string" || !COMMIT.test(params.commit)) invalid("commit must be the head commit's 40-character id")
  const body = params.body
  if (typeof body !== "string" || body.length > 60_000 || body.includes("\0")) invalid("body must be text up to 60000 characters")
  const list = params.comments ?? []
  if (!Array.isArray(list) || list.length > MAX_REVIEW_COMMENTS) invalid(`comments must be a list of at most ${String(MAX_REVIEW_COMMENTS)}`)
  const comments = list.map((value: unknown): ReviewComment => {
    const item = typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : invalid("each comment must be an object")
    const line = parseOptionalBound(item.line, 1, 10_000_000, "comment line") ?? invalid("each comment needs a line")
    const side = item.side === undefined ? "RIGHT" : item.side === "RIGHT" || item.side === "LEFT" ? item.side : invalid("comment side must be RIGHT or LEFT")
    if (typeof item.body !== "string" || item.body.trim().length === 0 || item.body.length > 8_000 || item.body.includes("\0")) invalid("each comment needs text up to 8000 characters")
    return { path: diffPath(item.path), line, side, body: item.body }
  })
  if (body.trim().length === 0 && comments.length === 0) invalid("a review needs a body or at least one comment")
  return { commit: params.commit, body, comments }
}

function mergeInput(params: Record<string, unknown>): { readonly method: "merge" | "squash" | "rebase"; readonly headCommit: string; readonly subject?: string; readonly body?: string; readonly deleteBranch: boolean; readonly auto: boolean } {
  const method = parseScalarEnum(params.method, ["merge", "squash", "rebase"] as const, "method") ?? invalid("method is required")
  if (typeof params.headCommit !== "string" || !COMMIT.test(params.headCommit)) invalid("headCommit must be the 40-character id of the head the person saw")
  const subject = params.subject
  if (subject !== undefined && (typeof subject !== "string" || subject.trim().length === 0 || subject.length > 256 || /[\r\n\0]/.test(subject))) invalid("subject must be one line of 1 to 256 characters")
  const body = params.body
  if (body !== undefined && (typeof body !== "string" || body.length > 65_536 || body.includes("\0"))) invalid("body must be text up to 65536 characters")
  return { method, headCommit: params.headCommit, ...(typeof subject === "string" ? { subject } : {}), ...(typeof body === "string" ? { body } : {}), deleteBranch: optionalBoolean(params.deleteBranch) === true, auto: optionalBoolean(params.auto) === true }
}

function searchInput(params: Record<string, unknown>): { readonly group: "review-requested" | "authored" | "team"; readonly limit: number; readonly team?: ReviewTeam; readonly text?: string } {
  const group = parseScalarEnum(params.group, ["review-requested", "authored", "team"] as const, "group") ?? invalid("group is required")
  const limit = parseOptionalBound(params.limit, 1, REVIEW_SEARCH_MAX, "limit") ?? 20
  let team: ReviewTeam | undefined
  if (params.team !== undefined) {
    if (group !== "team" || typeof params.team !== "string") invalid("team is invalid")
    const [org, slug, extra] = params.team.split("/")
    if (extra !== undefined) invalid("team must be org/slug")
    team = { org: githubSegment(org, "team org"), slug: githubSegment(slug, "team slug") }
  }
  const text = params.query
  if (text !== undefined && (typeof text !== "string" || text.length > REVIEW_QUERY_MAX_CHARS || /[\r\n\0]/.test(text))) invalid(`query must be one line up to ${String(REVIEW_QUERY_MAX_CHARS)} characters`)
  return { group, limit, ...(team === undefined ? {} : { team }), ...(typeof text === "string" && text.trim().length > 0 ? { text } : {}) }
}

function issueSearchInput(params: Record<string, unknown>): { readonly state: "open" | "closed" | "all"; readonly limit: number; readonly labels?: readonly string[]; readonly assignee?: string; readonly repos?: readonly string[]; readonly text?: string } {
  const state = parseScalarEnum(params.state, ["open", "closed", "all"] as const, "state") ?? "open"
  const limit = parseOptionalBound(params.limit, 1, REVIEW_SEARCH_MAX, "limit") ?? 50
  const labels = Array.isArray(params.labels)
    ? params.labels
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0 && item.length <= 50 && !/[\r\n\0]/.test(item))
        .slice(0, 10)
    : undefined
  const assignee = typeof params.assignee === "string" && params.assignee.trim().length > 0
    ? githubSegment(params.assignee.trim(), "assignee")
    : undefined
  const repos = Array.isArray(params.repos)
    ? params.repos
        .filter((item): item is string => typeof item === "string")
        .slice(0, 20)
        .map((item) => {
          const [owner, repo, extra] = item.trim().split("/")
          if (extra !== undefined) invalid("repo must be owner/repo")
          return `${githubSegment(owner, "owner")}/${githubSegment(repo, "repo")}`
        })
    : undefined
  const text = params.query
  if (text !== undefined && (typeof text !== "string" || text.length > REVIEW_QUERY_MAX_CHARS || /[\r\n\0]/.test(text))) invalid(`query must be one line up to ${String(REVIEW_QUERY_MAX_CHARS)} characters`)
  return {
    state,
    limit,
    ...(labels !== undefined && labels.length > 0 ? { labels } : {}),
    ...(assignee === undefined ? {} : { assignee }),
    ...(repos !== undefined && repos.length > 0 ? { repos } : {}),
    ...(typeof text === "string" && text.trim().length > 0 ? { text } : {}),
  }
}

function diffPath(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 1_024 || value.includes("\0") || /[\r\n]/.test(value)) invalid("path is invalid")
  return value
}

/** What a webhook sent, as text an agent can read: no control characters but line breaks and tabs. */
export function githubCliOption(option: string | false | undefined): { readonly githubCli?: string } {
  if (option === false) return {}
  const found = option ?? Bun.which("gh", { PATH: filteredEnvironment().PATH ?? "" })
  return found === null || found.length === 0 ? {} : { githubCli: found }
}

export const CODE_HOST_METHODS = new Set(["codehost.list", "codehost.set", "codehost.connect", "codehost.disconnect", "codehost.status", "codehost.remotes"])
const MAX_PROJECT_REMOTES = 64

/** The person's answers about git hosts, and which GitHub hosts they connected through `gh`. */
export async function dispatchCodeHost(services: ControlServices, method: string, params: Record<string, unknown>, cwd: string): Promise<unknown> {
  try {
    switch (method) {
      case "codehost.list": {
        const listing = await services.codeHosts.list()
        return { hosts: listing.hosts, ...(listing.invalid ? { problem: "CODEHOST_STORE_INVALID" } : {}) }
      }
      case "codehost.set":
        return await services.codeHosts.set(parseCodeHost(params.host), parseGitService(params.service))
      case "codehost.connect": {
        const host = parseCodeHost(params.host)
        if (params.via !== "gh") throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "via must be gh")
        await refuseOtherHost(services, host)
        if (services.githubCli === undefined) throw new ControlRpcError("CONTROL_PR_UNAVAILABLE", 501, "install the GitHub CLI (gh) first")
        return await services.codeHosts.connect(host, "gh")
      }
      case "codehost.disconnect":
        return await services.codeHosts.disconnect(parseCodeHost(params.host))
      case "codehost.status": {
        const host = parseCodeHost(params.host)
        await refuseOtherHost(services, host)
        if (services.githubCli === undefined) return { state: "missing" }
        const command = services.githubCli
        return await fromCli("read its sign-in", () => gitHubCliLogin({ command, cwd, host }))
      }
      case "codehost.remotes":
        return await projectRemotes(services, params.path)
      default:
        throw new ControlRpcError("CONTROL_UNKNOWN_METHOD", 400, `unknown control method '${method}'`)
    }
  } catch (error) {
    if (!(error instanceof CodeHostError)) throw error
    if (error.code === "limit") throw new ControlRpcError("CONTROL_CODEHOST_LIMIT", 409, error.message)
    throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, error.message)
  }
}

/**
 * A project folder's remotes and checked-out branch for a client with no thread there yet, so it
 * can say what the folder is connected to and where a new thread would work: the same offline read
 * as `git.remote.list`, with the person's answers applied.
 */
async function projectRemotes(services: ControlServices, value: unknown): Promise<unknown> {
  if (typeof value !== "string" || value.length === 0 || value.length > 4_096 || value.includes("\0") || !isAbsolute(value))
    throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "path must be an absolute folder path")
  const folder = await realpath(value).catch(() => undefined)
  if (folder === undefined || !(await stat(folder)).isDirectory()) throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "path is not an existing folder")
  const workspace = new GitWorkspace({ root: folder, hints: () => services.codeHosts.hints() })
  try {
    const signal = AbortSignal.timeout(10_000)
    const [remotes, head] = await Promise.all([workspace.remotes(signal), workspace.head(signal)])
    return { git: true, remotes: remotes.slice(0, MAX_PROJECT_REMOTES), ...head }
  } catch (error) {
    if (outsideWorkTree(error)) return { git: false }
    throw error
  }
}

/** Web Push to the desktop's paired phones: the key phones subscribe with, and one message. */
export async function pushRpc(push: ControlServices["push"], method: string, params: Record<string, unknown>): Promise<unknown> {
  try {
    push.vapid ??= vapidKeys(push.dir)
    const vapid = await push.vapid.catch((error: unknown) => {
      push.vapid = undefined
      throw error
    })
    if (method === "push.vapid") return { publicKey: vapid.publicKey }
    return await sendPush({ vapid, subscription: parseSubscription(params.subscription), contact: parseContact(params.contact), message: parseMessage(params.message), ...(push.fetch === undefined ? {} : { fetch: push.fetch }) })
  } catch (error) {
    if (!(error instanceof PushError)) throw error
    if (error.code === "PUSH_INVALID") throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, error.message)
    throw new ControlRpcError("CONTROL_PUSH_FAILED", 502, error.message)
  }
}

async function refuseOtherHost(services: ControlServices, host: string): Promise<void> {
  const answered = (await services.codeHosts.list()).hosts.find((record) => record.host === host)?.service
  const known = knownHostService(host.replace(/:\d+$/, ""))
  refuseOtherService(answered !== undefined ? { service: answered, serviceFrom: "user" } : known !== undefined ? { service: known, serviceFrom: "host" } : {})
}

async function invokeGitHub(registry: ConnectorRegistry, action: string, input: Record<string, unknown>, cwd: string, capabilities: readonly string[]): Promise<unknown> {
  try {
    return await registry.invoke(GITHUB_CONNECTOR_ID, action, input, {
      cwd,
      signal: AbortSignal.timeout(60_000),
      allowedCapabilities: capabilities,
      approve: () => true,
      maxOutputBytes: 1024 * 1024,
    })
  } catch (error) {
    if (!(error instanceof ConnectorError)) throw error
    switch (error.code) {
      case "CONNECTOR_INVALID":
        throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "pull request input is invalid")
      case "CONNECTOR_CREDENTIALS":
        throw new ControlRpcError("CONTROL_PR_CREDENTIALS", 501, "github credentials are not configured")
      case "CONNECTOR_AUTH_FAILED":
        throw new ControlRpcError("CONTROL_PR_AUTH_FAILED", 502, "github rejected the configured credentials")
      case "CONNECTOR_RATE_LIMITED":
        throw new ControlRpcError("CONTROL_PR_RATE_LIMITED", 429, "github rate limit reached")
      case "CONNECTOR_TIMEOUT":
      case "CONNECTOR_CANCELLED":
        throw new ControlRpcError("CONTROL_PR_TIMEOUT", 504, "github request timed out")
      default:
        throw new ControlRpcError("CONTROL_PR_FAILED", 502, "github request failed")
    }
  }
}
