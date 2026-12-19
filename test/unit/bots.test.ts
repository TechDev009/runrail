import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  BOT_TEMPLATES,
  BotError,
  botMemoryScope,
  MAX_BOT_RUNS_KEPT,
  MAX_SOUL_CHARS,
  parseBot,
  parseBotSoul,
} from "../../src/bots/schema.ts"
import { BotStore } from "../../src/bots/store.ts"
import { botScope, isBotScope, MemoryService } from "../../src/memory/service.ts"
import { MemoryError } from "../../src/memory/types.ts"

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "runrail-bots-test-"))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe("bots schema", () => {
  test("parses valid bot definitions and defaults", () => {
    const bot = parseBot({
      id: "issue-triager_1",
      name: "Issue Triager",
      trigger: { kind: "github-issue-opened", labels: ["bug", "bug", "triage"] },
      readOnly: true,
    })
    expect(bot.id).toBe("issue-triager_1")
    expect(bot.state).toBe("off")
    expect(bot.where).toBe("worktree")
    expect(bot.readOnly).toBe(true)
    expect(bot.budget).toEqual({ maxMinutes: 30, maxRunsPerHour: 6 })
    expect(bot.trigger).toEqual({ kind: "github-issue-opened", labels: ["bug", "triage"] })
  })

  test("rejects traversal IDs, dash-prefixed labels, control chars, and oversized SOUL", () => {
    for (const badId of ["", "../etc", "a/b", "a.b", "-flag", "x".repeat(65)]) {
      expect(() => parseBot({ id: badId, name: "Bad" })).toThrow(BotError)
    }
    expect(() =>
      parseBot({
        id: "ok",
        name: "Bad Label",
        trigger: { kind: "github-issue-opened", labels: ["--exec"] },
      }),
    ).toThrow(BotError)
    expect(() => parseBot({ id: "ok", name: "Line1\nLine2" })).toThrow(BotError)
    expect(() => parseBotSoul("a".repeat(MAX_SOUL_CHARS + 1))).toThrow(BotError)
    expect(() => parseBotSoul("hello\0world")).toThrow(BotError)
  })

  test("ships valid starter templates", () => {
    expect(BOT_TEMPLATES.length).toBeGreaterThanOrEqual(3)
    for (const template of BOT_TEMPLATES) {
      const parsed = parseBot({ ...template })
      expect(parsed.id).toBe(template.id)
      expect(parseBotSoul(template.soul)).toBe(template.soul)
      expect(botMemoryScope(template.id)).toBe(`bot:${template.id}`)
    }
  })
})

describe("BotStore", () => {
  test("saves, updates, toggles state, reads/writes SOUL.md, records bounded runs, and deletes", async () => {
    await withTempDir(async (dir) => {
      const store = new BotStore(join(dir, "bots"))
      const created = await store.save(
        {
          id: "triager",
          name: "Triager",
          description: "Triages issues",
          state: "off",
          trigger: { kind: "github-issue-opened", labels: ["bug"] },
          project: "proj-a",
          root: "/tmp/proj-a",
        },
        { soul: "# Triager\nKeep concise.", now: 1_000 },
      )
      expect(created.memoryScope).toBe("bot:triager")
      expect(created.createdAt).toBe(1_000)
      expect(await store.readSoul("triager")).toBe("# Triager\nKeep concise.")

      const turnedOn = await store.setState("triager", "on", 2_000)
      expect(turnedOn.state).toBe("on")
      expect(turnedOn.enabledAt).toBe(2_000)

      await store.writeSoul("triager", "# Triager v2", 3_000)
      expect(await store.readSoul("triager")).toBe("# Triager v2")

      for (let i = 0; i < MAX_BOT_RUNS_KEPT + 5; i += 1) {
        await store.recordRun("triager", {
          runId: `run-${String(i)}`,
          trigger: "github-issue-opened",
          ref: `#${String(i)}`,
          state: "succeeded",
          startedAt: 4_000 + i,
          endedAt: 4_001 + i,
        })
      }
      const fetched = await store.get("triager")
      expect(fetched.runs.length).toBe(MAX_BOT_RUNS_KEPT)
      expect(fetched.runs[0]?.runId).toBe(`run-${String(MAX_BOT_RUNS_KEPT + 4)}`)

      expect((await store.list("proj-a")).length).toBe(1)
      expect((await store.list("proj-b")).length).toBe(0)

      const removed = await store.delete("triager")
      expect(removed.deleted).toBe(true)
      expect(await store.list()).toEqual([])
    })
  })

  test("refuses symlinks, path traversal, and mismatched manifest ids", async () => {
    await withTempDir(async (dir) => {
      const botsDir = join(dir, "bots")
      const outside = join(dir, "outside")
      await mkdir(botsDir, { recursive: true })
      await mkdir(outside, { recursive: true })
      await writeFile(join(outside, "bot.json"), JSON.stringify({ id: "escape", name: "Escape" }))
    await writeFile(join(outside, "linked.json"), JSON.stringify({ id: "linked", name: "Linked" }))
      await symlink(outside, join(botsDir, "escape"))
    const linkedDir = join(botsDir, "linked")
    await mkdir(linkedDir)
    await symlink(join(outside, "linked.json"), join(linkedDir, "bot.json"))

      const store = new BotStore(botsDir)
      await expect(store.get("escape")).rejects.toThrow(BotError)
    await expect(store.get("linked")).rejects.toThrow(BotError)
      await expect(store.get("../outside")).rejects.toThrow(BotError)

      const tampered = join(botsDir, "spoof")
      await mkdir(tampered, { recursive: true })
      await writeFile(join(tampered, "bot.json"), JSON.stringify({ id: "other", name: "Spoof" }))
      expect(await store.list()).toEqual([])
    })
  })

  test("serializes concurrent run updates without losing entries", async () => {
    await withTempDir(async (dir) => {
      const store = new BotStore(join(dir, "bots"))
      await store.save({ id: "worker", name: "Worker", trigger: { kind: "manual" } })
      await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          store.recordRun("worker", {
            runId: `r-${String(i)}`,
            trigger: "manual",
            state: "succeeded",
            startedAt: 100 + i,
          }),
        ),
      )
      const fetched = await store.get("worker")
      expect(fetched.runs.length).toBe(10)
    })
  })
})

describe("bot:<id> memory scope isolation", () => {
  test("validates bot scopes and isolates recall across bots and project", async () => {
    await withTempDir(async (dir) => {
      expect(botScope("triager")).toBe("bot:triager")
      expect(isBotScope("bot:triager")).toBe(true)
      expect(isBotScope("bot:../bad")).toBe(false)
      expect(() => botScope("../bad")).toThrow(MemoryError)

      const service = new MemoryService({ dir: join(dir, "memory"), root: dir })
      try {
        expect(service.scope("bot:alpha")).toBe("bot:alpha")
        expect(service.scopeName("bot:alpha")).toBe("bot:alpha")
        expect(() => service.scope("bot:../evil")).toThrow(MemoryError)
        expect(service.scopes(["project", "person", "bot:alpha"])).toEqual([
          service.projectScope!,
          "person",
          "bot:alpha",
        ])

        await service.local.add({ scope: service.scope("bot:alpha"), text: "Alpha triages billing issues carefully" })
        await service.local.add({ scope: service.scope("bot:beta"), text: "Beta watches deployment rollbacks" })
        await service.local.add({ scope: service.scope("project"), text: "Project uses Bun for unit tests" })

        const alphaHits = await service.recall("billing issues", [service.scope("bot:alpha")], 10)
        expect(alphaHits.hits.map((hit) => hit.scope)).toEqual(["bot:alpha"])

        const betaCross = await service.recall("billing issues", [service.scope("bot:beta")], 10)
        expect(betaCross.hits).toEqual([])

        const betaHits = await service.recall("deployment rollbacks", [service.scope("bot:beta")], 10)
        expect(betaHits.hits.map((hit) => hit.scope)).toEqual(["bot:beta"])

        const defaultHits = await service.recall("billing issues", service.scopes(undefined), 10)
        expect(defaultHits.hits.every((hit) => !isBotScope(hit.scope))).toBe(true)

        const projectHits = await service.recall("Bun unit tests", service.scopes(undefined), 10)
        expect(projectHits.hits.map((hit) => hit.scope)).toEqual([service.projectScope!])
      } finally {
        await service.close()
      }
    })
  })
})
