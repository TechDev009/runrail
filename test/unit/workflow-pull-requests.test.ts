import { afterEach, expect, test } from "bun:test"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { pullRequestRef, watchedPullRequests } from "../../src/workflows/pull-requests.ts"

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fakeGh(root: string, output: string): Promise<{ readonly command: string; readonly argsFile: string }> {
  const command = join(root, "gh")
  const argsFile = join(root, "args.txt")
  const outputFile = join(root, "output.json")
  const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`
  await writeFile(outputFile, output)
  await writeFile(command, `#!/bin/sh\nprintf '%s\\n' "$@" > ${quote(argsFile)}\ncat ${quote(outputFile)}\n`)
  await chmod(command, 0o755)
  return { command, argsFile }
}

test("PR trigger references reject invalid numbers and sanitize optional display fields", () => {
  for (const value of [null, [], "42", {}, { number: 0 }, { number: -1 }, { number: 1.5 }, { number: Number.MAX_SAFE_INTEGER + 1 }]) {
    expect(pullRequestRef(value)).toEqual([])
  }

  const title = `Review\r\n${"x".repeat(250)}`
  const [ref] = pullRequestRef({ number: 42, title, url: "https://github.com/example/project/pull/42" })
  expect(ref).toMatchObject({ number: 42, url: "https://github.com/example/project/pull/42" })
  expect(ref?.title).toHaveLength(200)
  expect(ref?.title).not.toMatch(/[\r\n]/)

  expect(pullRequestRef({ number: 7, title: 12, url: "http://github.com/example/project/pull/7" })).toEqual([{ number: 7 }])
  expect(pullRequestRef({ number: 8, url: `https://example.test/${"x".repeat(500)}` })).toEqual([{ number: 8 }])
  expect(pullRequestRef({ number: 9, url: "https://example.test/a b" })).toEqual([{ number: 9 }])
})

test("PR polling asks gh for bounded open PR data and only adds the review-request filter when needed", async () => {
  const root = await mkdtemp(join("/tmp", "runrail-pr-poll-"))
  roots.push(root)
  const { command, argsFile } = await fakeGh(root, JSON.stringify([
    { number: 12, title: "Review this", url: "https://github.com/o/r/pull/12" },
    { number: "13", title: "invalid number", url: "https://github.com/o/r/pull/13" },
    null,
  ]))

  expect(await watchedPullRequests(command, root, "pr-opened")).toEqual([
    { number: 12, title: "Review this", url: "https://github.com/o/r/pull/12" },
  ])
  expect((await readFile(argsFile, "utf8")).trim().split("\n")).toEqual([
    "pr", "list", "--state", "open", "--json", "number,title,url,headRefOid,isDraft,additions,deletions", "--limit", "20",
  ])

  await watchedPullRequests(command, root, "pr-review-requested")
  expect((await readFile(argsFile, "utf8")).trim().split("\n")).toEqual([
    "pr", "list", "--state", "open", "--json", "number,title,url,headRefOid,isDraft,additions,deletions", "--limit", "20", "--search", "user-review-requested:@me",
  ])
})

test("PR polling refuses malformed JSON and ignores valid non-array output", async () => {
  const root = await mkdtemp(join("/tmp", "runrail-pr-poll-invalid-"))
  roots.push(root)
  const malformed = await fakeGh(root, "not json")
  await expect(watchedPullRequests(malformed.command, root, "pr-opened")).rejects.toThrow()

  const nonArray = await fakeGh(root, JSON.stringify({ number: 2, title: "not a list" }))
  await expect(watchedPullRequests(nonArray.command, root, "pr-opened")).resolves.toEqual([])
})
