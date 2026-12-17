import { expect, test } from "bun:test"
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readRegularFile } from "../../src/files/read-regular-file.ts"

test("reads one regular file through a no-follow handle and enforces the byte bound", async () => {
  const root = await mkdtemp(join(tmpdir(), "runrail-regular-file-"))
  const file = join(root, "value.txt")
  const link = join(root, "link.txt")
  try {
    await writeFile(file, "bounded", "utf8")
    const complete = await readRegularFile(file, 7)
    expect([complete.bytes.toString("utf8"), complete.truncated, complete.info.isFile()]).toEqual(["bounded", false, true])

    const prefix = await readRegularFile(file, 3)
    expect([prefix.bytes.toString("utf8"), prefix.truncated]).toEqual(["bou", true])

    await symlink(file, link)
    await expect(readRegularFile(link, 7)).rejects.toThrow()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
