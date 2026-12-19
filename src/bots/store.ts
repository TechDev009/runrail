import { constants } from "node:fs"
import { lstat, mkdir, open, readFile, readdir, rm } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import { FileLockError, withFileLock } from "../auth/lock.ts"
import { writeFileAtomic } from "../runtime/atomic-write.ts"
import { nextRun } from "../workflows/schema.ts"
import type { PullRequestRef } from "../workflows/store.ts"
import {
  BOT_ID,
  BOT_POLL_MS,
  BotError,
  botMemoryScope,
  MAX_BOT_RUNS_KEPT,
  MAX_BOT_RUNS_PER_POLL,
  MAX_BOTS,
  MAX_SOUL_CHARS,
  parseBot,
  parseBotRunRecord,
  parseBotSoul,
  type BotDefinition,
  type BotIssueRef,
  type BotRunRecord,
  type BotState,
  type BotTrigger,
  type BotWatch,
  type StoredBot,
} from "./schema.ts"

/**
 * Local-first storage for bots under `~/.runrail/bots/<id>/`:
 * - `bot.json`: manifest, timestamps, trigger watch state, and bounded run history
 * - `SOUL.md`: persona / system instructions
 * Memory lives in the shared MemoryService under scope `bot:<id>`.
 */

const MANIFEST_FILE = "bot.json"
const SOUL_FILE = "SOUL.md"
const LOCK_FILE = ".bots.lock"
const MAX_SEEN = 200
const HOUR_MS = 3_600_000

export interface BotDueRun {
  readonly botId: string
  readonly name: string
  readonly root?: string
  readonly trigger: BotTrigger["kind"]
  readonly issue?: BotIssueRef
  readonly pr?: PullRequestRef
}

export interface BotPollers {
  readonly listIssues?: (root: string, labels?: readonly string[]) => Promise<readonly BotIssueRef[]>
  readonly listPullRequests?: (root: string, trigger: "pr-opened" | "pr-review-requested") => Promise<readonly PullRequestRef[]>
}

export class BotStore {
  readonly #root: string
  #queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly dir: string) {
    this.#root = resolve(dir)
  }

  /** Memory scope key isolating one bot's memories from other bots and projects. */
  memoryScope(id: string): string {
    return botMemoryScope(id)
  }

  async list(project?: string): Promise<readonly StoredBot[]> {
    let entries: string[]
    try {
      entries = await readdir(this.#root)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw new BotError("BOT_STORE_FAILED", "the bots directory could not be read")
    }
    const bots: StoredBot[] = []
    for (const entry of entries) {
      if (!BOT_ID.test(entry)) continue
      const bot = await this.#readOne(entry).catch(() => undefined)
      if (bot === undefined) continue
      if (project !== undefined && bot.project !== project) continue
      bots.push(bot)
      if (bots.length >= MAX_BOTS) break
    }
    return bots.sort((a, b) => a.id.localeCompare(b.id))
  }

  async get(id: string): Promise<StoredBot> {
    this.#assertId(id)
    const bot = await this.#readOne(id)
    if (bot === undefined) throw new BotError("BOT_NOT_FOUND", "no bot has that id")
    return bot
  }

  async readSoul(id: string): Promise<string> {
    const dir = await this.#verifiedBotDir(id)
    try {
      const stat = await lstat(join(dir, SOUL_FILE))
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new BotError("BOT_STORE_FAILED", "SOUL.md must be a regular file")
      }
      if (stat.size > MAX_SOUL_CHARS * 4) {
        throw new BotError("BOT_INVALID", `SOUL.md exceeds ${String(MAX_SOUL_CHARS)} characters`)
      }
      return parseBotSoul(await readFile(join(dir, SOUL_FILE), "utf8"))
    } catch (error) {
      if (error instanceof BotError) throw error
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        await this.get(id)
        return ""
      }
      throw new BotError("BOT_STORE_FAILED", "SOUL.md could not be read")
    }
  }

  save(input: unknown, options: { readonly soul?: unknown; readonly now?: number } = {}): Promise<StoredBot> {
    const bot = parseBot(input)
    const soul = options.soul === undefined ? undefined : parseBotSoul(options.soul)
    const now = options.now ?? Date.now()
    return this.#locked(async () => {
      const before = await this.#readOne(bot.id)
      if (before === undefined) {
        const existing = await this.list()
        if (existing.length >= MAX_BOTS) {
          throw new BotError("BOT_INVALID", `there are already ${String(MAX_BOTS)} bots`)
        }
      }
      const sameTrigger = before !== undefined && JSON.stringify(before.trigger) === JSON.stringify(bot.trigger)
      const turnedOn = bot.state === "on" && before?.state !== "on"
      const stored: StoredBot = {
        ...plainOf(bot),
        memoryScope: botMemoryScope(bot.id),
        createdAt: before?.createdAt ?? now,
        updatedAt: now,
        ...(bot.state !== "on"
          ? {}
          : turnedOn || !sameTrigger
            ? { enabledAt: now }
            : before?.enabledAt === undefined
              ? {}
              : { enabledAt: before.enabledAt }),
        ...(sameTrigger && !turnedOn && before?.firedAt !== undefined ? { firedAt: before.firedAt } : {}),
        ...(sameTrigger && !turnedOn && before?.watch !== undefined ? { watch: before.watch } : {}),
        runs: before?.runs ?? [],
      }
      const dir = await this.#ensureBotDir(bot.id)
      await writeFileAtomic(join(dir, MANIFEST_FILE), `${JSON.stringify({ version: 1, ...stored }, null, 2)}\n`, 0o600)
      if (soul !== undefined) {
        await writeFileAtomic(join(dir, SOUL_FILE), soul, 0o600)
      }
      return stored
    })
  }

  writeSoul(id: string, soulInput: unknown, now = Date.now()): Promise<StoredBot> {
    this.#assertId(id)
    const soul = parseBotSoul(soulInput)
    return this.#locked(async () => {
      const current = await this.#readOne(id)
      if (current === undefined) throw new BotError("BOT_NOT_FOUND", "no bot has that id")
      const dir = await this.#verifiedBotDir(id)
      const updated: StoredBot = { ...current, updatedAt: now }
      await writeFileAtomic(join(dir, SOUL_FILE), soul, 0o600)
      await writeFileAtomic(join(dir, MANIFEST_FILE), `${JSON.stringify({ version: 1, ...updated }, null, 2)}\n`, 0o600)
      return updated
    })
  }

  setState(id: string, state: BotState, now = Date.now()): Promise<StoredBot> {
    this.#assertId(id)
    if (state !== "on" && state !== "off") {
      return Promise.reject(new BotError("BOT_INVALID", "bot.state must be on or off"))
    }
    return this.#locked(async () => {
      const current = await this.#readOne(id)
      if (current === undefined) throw new BotError("BOT_NOT_FOUND", "no bot has that id")
      const dir = await this.#verifiedBotDir(id)
      const turnedOn = state === "on" && current.state !== "on"
      let updated: StoredBot = {
        ...current,
        state,
        updatedAt: now,
        ...(state !== "on"
          ? { enabledAt: undefined }
          : turnedOn
            ? { enabledAt: now }
            : current.enabledAt === undefined
              ? {}
              : { enabledAt: current.enabledAt }),
      }
      if (turnedOn) updated = withoutKey(withoutKey(updated, "watch"), "firedAt")
      const clean = updated.enabledAt === undefined ? withoutKey(updated, "enabledAt") : updated
      await writeFileAtomic(join(dir, MANIFEST_FILE), `${JSON.stringify({ version: 1, ...clean }, null, 2)}\n`, 0o600)
      return clean
    })
  }

  recordRun(id: string, runInput: BotRunRecord): Promise<StoredBot> {
    this.#assertId(id)
    const run = parseBotRunRecord(runInput)
    if (run === undefined) return Promise.reject(new BotError("BOT_INVALID", "invalid bot run record"))
    return this.#locked(async () => {
      const current = await this.#readOne(id)
      if (current === undefined) throw new BotError("BOT_NOT_FOUND", "no bot has that id")
      const dir = await this.#verifiedBotDir(id)
      const runs = [run, ...current.runs.filter((entry) => entry.runId !== run.runId)].slice(0, MAX_BOT_RUNS_KEPT)
      const updated: StoredBot = { ...current, runs }
      await writeFileAtomic(join(dir, MANIFEST_FILE), `${JSON.stringify({ version: 1, ...updated }, null, 2)}\n`, 0o600)
      return updated
    })
  }

  /**
   * Finds due bot runs at `now`, enforcing `BOT_POLL_MS` between GitHub polls, seeding seen items
   * on the first poll so enabling a bot never floods old issues/PRs, and capping hourly runs by
   * each bot's `budget.maxRunsPerHour`.
   */
  async due(now: number, pollers: BotPollers = {}, project?: string): Promise<readonly BotDueRun[]> {
    const snapshot = await this.list(project)
    const issuePolls = new Map<string, readonly BotIssueRef[] | undefined>()
    const prPolls = new Map<string, readonly PullRequestRef[] | undefined>()

    for (const bot of snapshot) {
      if (bot.state !== "on" || bot.root === undefined) continue
      if (bot.watch !== undefined && now - bot.watch.polledAt < BOT_POLL_MS) continue
      if (bot.trigger.kind === "github-issue-opened" && pollers.listIssues !== undefined) {
        issuePolls.set(bot.id, await pollers.listIssues(bot.root, bot.trigger.labels).catch(() => undefined))
      } else if ((bot.trigger.kind === "pr-opened" || bot.trigger.kind === "pr-review-requested") && pollers.listPullRequests !== undefined) {
        prPolls.set(bot.id, await pollers.listPullRequests(bot.root, bot.trigger.kind).catch(() => undefined))
      }
    }

    return this.#locked(async () => {
      const bots = await this.list(project)
      const due: BotDueRun[] = []
      for (const bot of bots) {
        if (bot.state !== "on") continue
        const settled = settleBot(bot, now, issuePolls, prPolls)
        if (settled.changed) {
          const dir = await this.#verifiedBotDir(bot.id)
          await writeFileAtomic(join(dir, MANIFEST_FILE), `${JSON.stringify({ version: 1, ...settled.bot }, null, 2)}\n`, 0o600)
        }
        due.push(...settled.due)
      }
      return due
    })
  }

  delete(id: string): Promise<{ readonly deleted: boolean }> {
    this.#assertId(id)
    return this.#locked(async () => {
      const dir = this.#botPath(id)
      const stat = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined
        throw error
      })
      if (stat === undefined) return { deleted: false }
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new BotError("BOT_STORE_FAILED", "bot path is not a regular directory")
      }
      await rm(dir, { recursive: true, force: false })
      return { deleted: true }
    })
  }

  #assertId(id: string): void {
    if (!BOT_ID.test(id)) throw new BotError("BOT_INVALID", "bot.id must be 1-64 letters, digits, dashes or underscores")
  }

  #botPath(id: string): string {
    this.#assertId(id)
    const candidate = resolve(this.#root, id)
    if (!candidate.startsWith(this.#root + sep)) {
      throw new BotError("BOT_INVALID", "bot path escapes bots directory")
    }
    return candidate
  }

  async #verifiedBotDir(id: string): Promise<string> {
    const dir = this.#botPath(id)
    const stat = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined
      throw error
    })
    if (stat !== undefined && (stat.isSymbolicLink() || !stat.isDirectory())) {
      throw new BotError("BOT_STORE_FAILED", "bot path is not a regular directory")
    }
    return dir
  }

  async #ensureBotDir(id: string): Promise<string> {
    await mkdir(this.#root, { recursive: true, mode: 0o700 })
    const dir = await this.#verifiedBotDir(id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    return dir
  }

  async #readOne(id: string): Promise<StoredBot | undefined> {
    const dir = await this.#verifiedBotDir(id)
    const manifestPath = join(dir, MANIFEST_FILE)
    let text: string
    let file: Awaited<ReturnType<typeof open>> | undefined
    try {
      file = await open(manifestPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      const [openedStat, pathStat] = await Promise.all([file.stat(), lstat(manifestPath)])
      if (
        !openedStat.isFile() ||
        pathStat.isSymbolicLink() ||
        !pathStat.isFile() ||
        openedStat.dev !== pathStat.dev ||
        openedStat.ino !== pathStat.ino
      ) {
        return undefined
      }
      text = await file.readFile("utf8")
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT" || code === "ELOOP") return undefined
      throw new BotError("BOT_STORE_FAILED", "the bot manifest could not be read")
    } finally {
      if (file !== undefined) {
        try {
          await file.close()
        } catch {
          throw new BotError("BOT_STORE_FAILED", "the bot manifest could not be closed")
        }
      }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return undefined
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined
    const item = parsed as Record<string, unknown>
    // Ensure directory name and manifest id agree so a copied/tampered manifest cannot masquerade.
    if (item.id !== id) return undefined
    let def: BotDefinition
    try {
      def = parseBot(item)
    } catch {
      return undefined
    }
    const number = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined)
    const createdAt = number(item.createdAt) ?? 0
    const updatedAt = number(item.updatedAt) ?? createdAt
    const enabledAt = number(item.enabledAt)
    const firedAt = number(item.firedAt)
    const watch = watchOf(item.watch)
    const runs = Array.isArray(item.runs)
      ? item.runs
          .slice(0, MAX_BOT_RUNS_KEPT)
          .flatMap((entry) => {
            const parsedRun = parseBotRunRecord(entry)
            return parsedRun === undefined ? [] : [parsedRun]
          })
      : []
    return {
      ...def,
      memoryScope: botMemoryScope(def.id),
      createdAt,
      updatedAt,
      ...(enabledAt === undefined ? {} : { enabledAt }),
      ...(firedAt === undefined ? {} : { firedAt }),
      ...(watch === undefined ? {} : { watch }),
      runs,
    }
  }

  #locked<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(async () => {
      await mkdir(this.#root, { recursive: true, mode: 0o700 })
      return withFileLock(join(this.#root, LOCK_FILE), work).catch((error: unknown) => {
        if (error instanceof FileLockError) throw new BotError("BOT_STORE_FAILED", "the bots store is busy")
        throw error
      })
    })
    this.#queue = next.catch(() => undefined)
    return next
  }
}

function settleBot(
  bot: StoredBot,
  now: number,
  issuePolls: ReadonlyMap<string, readonly BotIssueRef[] | undefined>,
  prPolls: ReadonlyMap<string, readonly PullRequestRef[] | undefined>,
): { readonly bot: StoredBot; readonly due: readonly BotDueRun[]; readonly changed: boolean } {
  const recentFired = (bot.watch?.fired ?? []).filter((at) => now - at < HOUR_MS)
  if (bot.trigger.kind === "schedule") {
    if (nextRun(bot.trigger.schedule, bot.firedAt ?? bot.enabledAt ?? bot.createdAt) > now) {
      return { bot, due: [], changed: false }
    }
    if (recentFired.length >= bot.budget.maxRunsPerHour) {
      return { bot, due: [], changed: false }
    }
    const fired = [...recentFired, now]
    const watch: BotWatch = { polledAt: now, seen: bot.watch?.seen ?? [], fired }
    return {
      bot: { ...bot, firedAt: now, watch },
      due: [{ botId: bot.id, name: bot.name, ...(bot.root === undefined ? {} : { root: bot.root }), trigger: "schedule" }],
      changed: true,
    }
  }

  if (bot.trigger.kind === "github-issue-opened") {
    if (!issuePolls.has(bot.id)) return { bot, due: [], changed: false }
    const open = issuePolls.get(bot.id)
    if (open === undefined) {
      return {
        bot: { ...bot, watch: { polledAt: now, seen: bot.watch?.seen ?? [], ...(recentFired.length === 0 ? {} : { fired: recentFired }) } },
        due: [],
        changed: true,
      }
    }
    const seen = new Set(bot.watch?.seen ?? [])
    let fired = [...recentFired]
    const due: BotDueRun[] = []
    let started = 0
    const requiredLabels = bot.trigger.labels?.map((label) => label.toLowerCase())

    for (const issue of open) {
      if (bot.watch === undefined) {
        // First poll seeds existing open issues without firing historical runs.
        seen.add(issue.number)
        continue
      }
      if (seen.has(issue.number)) continue
      if (requiredLabels !== undefined && requiredLabels.length > 0) {
        const issueLabels = new Set((issue.labels ?? []).map((label) => label.toLowerCase()))
        if (!requiredLabels.some((wanted) => issueLabels.has(wanted))) {
          continue
        }
      }
      if (started >= MAX_BOT_RUNS_PER_POLL || fired.length >= bot.budget.maxRunsPerHour) {
        continue
      }
      due.push({
        botId: bot.id,
        name: bot.name,
        ...(bot.root === undefined ? {} : { root: bot.root }),
        trigger: "github-issue-opened",
        issue,
      })
      seen.add(issue.number)
      started += 1
      fired = [...fired, now]
    }
    const kept = [...seen].slice(-MAX_SEEN)
    return {
      bot: { ...bot, ...(started > 0 ? { firedAt: now } : {}), watch: { polledAt: now, seen: kept, ...(fired.length === 0 ? {} : { fired }) } },
      due,
      changed: true,
    }
  }

  if (bot.trigger.kind === "pr-opened" || bot.trigger.kind === "pr-review-requested") {
    if (!prPolls.has(bot.id)) return { bot, due: [], changed: false }
    const open = prPolls.get(bot.id)
    if (open === undefined) {
      return {
        bot: { ...bot, watch: { polledAt: now, seen: bot.watch?.seen ?? [], ...(recentFired.length === 0 ? {} : { fired: recentFired }) } },
        due: [],
        changed: true,
      }
    }
    const seen = new Set(bot.watch?.seen ?? [])
    let fired = [...recentFired]
    const due: BotDueRun[] = []
    let started = 0
    for (const pr of open) {
      if (bot.watch === undefined) {
        seen.add(pr.number)
        continue
      }
      if (seen.has(pr.number) || pr.draft === true) continue
      if (started >= MAX_BOT_RUNS_PER_POLL || fired.length >= bot.budget.maxRunsPerHour) continue
      due.push({
        botId: bot.id,
        name: bot.name,
        ...(bot.root === undefined ? {} : { root: bot.root }),
        trigger: bot.trigger.kind,
        pr,
      })
      seen.add(pr.number)
      started += 1
      fired = [...fired, now]
    }
    const kept = [...seen].slice(-MAX_SEEN)
    return {
      bot: { ...bot, ...(started > 0 ? { firedAt: now } : {}), watch: { polledAt: now, seen: kept, ...(fired.length === 0 ? {} : { fired }) } },
      due,
      changed: true,
    }
  }

  return { bot, due: [], changed: false }
}

function watchOf(value: unknown): BotWatch | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const item = value as Record<string, unknown>
  if (typeof item.polledAt !== "number" || !Number.isFinite(item.polledAt) || !Array.isArray(item.seen)) return undefined
  const seen = item.seen.filter((entry): entry is number => typeof entry === "number" && Number.isSafeInteger(entry) && entry > 0).slice(-MAX_SEEN)
  const fired = Array.isArray(item.fired)
    ? item.fired.filter((at): at is number => typeof at === "number" && Number.isFinite(at)).slice(-120)
    : []
  return {
    polledAt: item.polledAt,
    seen,
    ...(fired.length === 0 ? {} : { fired }),
  }
}

function plainOf(bot: BotDefinition): BotDefinition {
  const { id, name, description, state, trigger, role, where, readOnly, budget, project, root } = bot
  return {
    id,
    name,
    ...(description === undefined ? {} : { description }),
    state,
    trigger,
    role,
    where,
    ...(readOnly === true ? { readOnly: true as const } : {}),
    budget,
    ...(project === undefined ? {} : { project }),
    ...(root === undefined ? {} : { root }),
  }
}

function withoutKey<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const copy = { ...value }
  delete copy[key]
  return copy
}
