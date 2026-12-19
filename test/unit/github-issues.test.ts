import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  commentIssueWithCli,
  createIssueWithCli,
  editIssueWithCli,
  GitHubCliError,
  issueWithCli,
  listAssigneesWithCli,
  listIssuesWithCli,
  listLabelsWithCli,
  setIssueStateWithCli,
} from "../../src/git/github-cli.ts"

const tempDirs: string[] = []
const REPO_URL = "https://ghe.example.test/acme/web"

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function makeFakeGh(handlerJs: string): { command: string; cwd: string; readCalls: () => Array<{ argv: string[]; stdin: string }> } {
  const dir = mkdtempSync(join(tmpdir(), "runrail-gh-test-"))
  tempDirs.push(dir)
  const logFile = join(dir, "calls.jsonl")
  const scriptPath = join(dir, "gh")
  const script = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs"
const argv = process.argv.slice(2)
const stdin = argv.includes("-") ? await Bun.stdin.text() : ""
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv, stdin }) + "\\n")
${handlerJs}
`
  writeFileSync(scriptPath, script, "utf8")
  chmodSync(scriptPath, 0o755)
  return {
    command: scriptPath,
    cwd: dir,
    readCalls: () => {
      try {
        const text = readFileSync(logFile, "utf8").trim()
        return text.length === 0 ? [] : text.split("\n").map((line) => JSON.parse(line) as { argv: string[]; stdin: string })
      } catch {
        return []
      }
    },
  }
}

describe("github-cli issues CRUD", () => {
  test("listIssuesWithCli passes filters and parses state, assignees, and commentsCount", async () => {
    const issueUrl = `${REPO_URL}/issues/42`
    const fake = makeFakeGh(`
      console.log(JSON.stringify([
        {
          number: 42,
          title: "Fix search staleness",
          state: "OPEN",
          author: { login: "alice" },
          labels: [{ name: "bug" }, { name: "p1" }],
          assignees: [{ login: "bob" }],
          comments: [{ id: "c1", body: "repro" }, { id: "c2", body: "on it" }],
          updatedAt: "2026-12-19T08:00:00Z",
          url: ${JSON.stringify(issueUrl)},
        },
      ]))
    `)
    const issues = await listIssuesWithCli({
      command: fake.command,
      cwd: fake.cwd,
      owner: "acme",
      repo: "web",
      limit: 50,
      state: "all",
      labels: ["bug", "p1"],
      assignee: "bob",
      search: "stale results",
    })
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({
      number: 42,
      state: "open",
      title: "Fix search staleness",
      author: "alice",
      labels: ["bug", "p1"],
      assignees: ["bob"],
      commentsCount: 2,
      url: issueUrl,
    })
    const [call] = fake.readCalls()
    expect(call?.argv).toContain("--state")
    expect(call?.argv).toContain("all")
    expect(call?.argv).toContain("--label")
    expect(call?.argv).toContain("bug")
    expect(call?.argv).toContain("--assignee")
    expect(call?.argv).toContain("bob")
    expect(call?.argv).toContain("--search")
    expect(call?.argv).toContain("stale results")
  })

  test("issueWithCli returns body and caps comments to newest 50", async () => {
    const issueUrl = `${REPO_URL}/issues/7`
    const fake = makeFakeGh(`
      const comments = Array.from({ length: 65 }, (_, i) => ({
        id: "c" + i,
        author: { login: "dev" },
        body: "comment " + i,
        createdAt: "2026-12-19T08:00:00Z",
        url: ${JSON.stringify(issueUrl)} + "#issuecomment-" + i,
      }))
      console.log(JSON.stringify({
        number: 7,
        title: "Long discussion",
        state: "CLOSED",
        author: { login: "alice" },
        labels: [],
        assignees: [{ login: "carol" }],
        comments,
        updatedAt: "2026-12-19T08:00:00Z",
        closedAt: "2026-12-19T09:00:00Z",
        url: ${JSON.stringify(issueUrl)},
        body: "Root cause details",
      }))
    `)
    const issue = await issueWithCli({ command: fake.command, cwd: fake.cwd, owner: "acme", repo: "web", number: 7 })
    expect(issue?.state).toBe("closed")
    expect(issue?.body).toBe("Root cause details")
    expect(issue?.commentsCount).toBe(65)
    expect(issue?.comments).toHaveLength(50)
    expect(issue?.comments?.[0]?.id).toBe("c15")
    expect(issue?.comments?.[49]?.id).toBe("c64")
    expect(issue?.closedAt).toBe(Date.parse("2026-12-19T09:00:00Z"))
  })

  test("createIssueWithCli writes body to stdin only and parses created issue URL", async () => {
    const createdUrl = `${REPO_URL}/issues/108`
    const fake = makeFakeGh(`console.log(${JSON.stringify(createdUrl)})`)
    const created = await createIssueWithCli({
      command: fake.command,
      cwd: fake.cwd,
      owner: "acme",
      repo: "web",
      title: "Add local bots",
      body: "Sensitive multi-line body\nwith details",
      labels: ["enhancement"],
      assignees: ["alice"],
    })
    expect(created).toEqual({ number: 108, url: createdUrl })
    const [call] = fake.readCalls()
    expect(call?.argv).toEqual([
      "issue",
      "create",
      "--repo",
      "acme/web",
      "--title=Add local bots",
      "--body-file",
      "-",
      "--label",
      "enhancement",
      "--assignee",
      "alice",
    ])
    expect(call?.stdin).toBe("Sensitive multi-line body\nwith details")
    expect(call?.argv.join(" ")).not.toContain("Sensitive")
  })

  test("editIssueWithCli updates fields over stdin and rejects empty patch", async () => {
    const fake = makeFakeGh(``)
    await editIssueWithCli({
      command: fake.command,
      cwd: fake.cwd,
      owner: "acme",
      repo: "web",
      number: 12,
      title: "Updated title",
      body: "Updated body",
      addLabels: ["ready"],
      removeLabels: ["triage"],
      addAssignees: ["alice"],
      removeAssignees: ["bob"],
    })
    const [call] = fake.readCalls()
    expect(call?.argv).toEqual([
      "issue",
      "edit",
      "12",
      "--repo",
      "acme/web",
      "--title=Updated title",
      "--body-file",
      "-",
      "--add-label",
      "ready",
      "--remove-label",
      "triage",
      "--add-assignee",
      "alice",
      "--remove-assignee",
      "bob",
    ])
    expect(call?.stdin).toBe("Updated body")

    await expect(editIssueWithCli({ command: fake.command, cwd: fake.cwd, owner: "acme", repo: "web", number: 12 })).rejects.toThrow(GitHubCliError)
  })

  test("commentIssueWithCli sends body via stdin and rejects blank comments", async () => {
    const commentUrl = `${REPO_URL}/issues/12#issuecomment-999`
    const fake = makeFakeGh(`console.log(${JSON.stringify(commentUrl)})`)
    const res = await commentIssueWithCli({ command: fake.command, cwd: fake.cwd, owner: "acme", repo: "web", number: 12, body: "Looks good to ship." })
    expect(res).toEqual({ url: commentUrl })
    const [call] = fake.readCalls()
    expect(call?.stdin).toBe("Looks good to ship.")
    await expect(commentIssueWithCli({ command: fake.command, cwd: fake.cwd, owner: "acme", repo: "web", number: 12, body: "   " })).rejects.toThrow(GitHubCliError)
  })

  test("setIssueStateWithCli closes with reason and reopens", async () => {
    const fake = makeFakeGh(``)
    await setIssueStateWithCli({ command: fake.command, cwd: fake.cwd, owner: "acme", repo: "web", number: 12, state: "closed", reason: "not planned" })
    await setIssueStateWithCli({ command: fake.command, cwd: fake.cwd, owner: "acme", repo: "web", number: 12, state: "open" })
    const calls = fake.readCalls()
    expect(calls[0]?.argv).toEqual(["issue", "close", "12", "--repo", "acme/web", "--reason", "not planned"])
    expect(calls[1]?.argv).toEqual(["issue", "reopen", "12", "--repo", "acme/web"])
  })

  test("listLabelsWithCli and listAssigneesWithCli parse bounded metadata", async () => {
    const fake = makeFakeGh(`
      if (argv[0] === "label") {
        console.log(JSON.stringify([{ name: "bug", color: "D73A4A", description: "Something is broken" }, { name: "bad-color", color: "not-hex" }]))
      } else {
        console.log(JSON.stringify([{ login: "alice" }, { login: "invalid user!" }, { login: "renovate[bot]" }]))
      }
    `)
    const labels = await listLabelsWithCli({ command: fake.command, cwd: fake.cwd, owner: "acme", repo: "web" })
    expect(labels).toEqual([
      { name: "bug", color: "d73a4a", description: "Something is broken" },
      { name: "bad-color" },
    ])
    const assignees = await listAssigneesWithCli({ command: fake.command, cwd: fake.cwd, owner: "acme", repo: "web", host: "ghe.example.test", limit: 25 })
    expect(assignees).toEqual(["alice", "renovate[bot]"])
    expect(fake.readCalls()[1]?.argv).toEqual(["api", "--hostname", "ghe.example.test", "repos/acme/web/assignees?per_page=25"])
  })

  test("rejects flag injection, invalid logins, newlines in titles, and invalid issue numbers", async () => {
    const fake = makeFakeGh(`throw new Error("should not spawn")`)
    const base = { command: fake.command, cwd: fake.cwd, owner: "acme", repo: "web" }

    await expect(listIssuesWithCli({ ...base, limit: 10, labels: ["--web"] })).rejects.toThrow(GitHubCliError)
    await expect(listIssuesWithCli({ ...base, limit: 10, search: "--help" })).rejects.toThrow(GitHubCliError)
    await expect(createIssueWithCli({ ...base, title: "line1\nline2" })).rejects.toThrow(GitHubCliError)
    await expect(createIssueWithCli({ ...base, title: "ok", assignees: ["--bad"] })).rejects.toThrow(GitHubCliError)
    await expect(createIssueWithCli({ ...base, title: "ok", body: "a".repeat(32_769) })).rejects.toThrow(GitHubCliError)
    await expect(issueWithCli({ ...base, number: 0 })).rejects.toThrow(GitHubCliError)
    expect(fake.readCalls()).toHaveLength(0)
  })
})
