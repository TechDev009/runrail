import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { constants, type Stats } from "node:fs"
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { dirname, join, relative, sep } from "node:path"
import { promisify } from "node:util"
import { validateSkillGitHttpsUrl } from "./catalog.ts"

const execFileAsync = promisify(execFile)

/**
 * Installs and uninstalls `SKILL.md` skill packs into project (`.agents/skills/<id>`)
 * or user (`~/.agents/skills/<id>`) scope with symlink rejection, path traversal
 * protection, content hashing, and script detection.
 */

export type SkillInstallScope = "project" | "user"

const SKILL_ID_RE = /^[a-z][a-z0-9._:-]{0,127}$/i
const MAX_FILES = 100
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_TOTAL_BYTES = 8 * 1024 * 1024
const SCRIPT_EXT_RE = /\.(sh|bash|zsh|py|js|mjs|cjs|ts|mts|rb|pl)$/i

export type SkillInstallSource =
  | { readonly kind: "local"; readonly path: string }
  | { readonly kind: "git"; readonly url: string; readonly ref?: string; readonly path?: string; readonly expectedContentHash?: string }

export interface InstalledSkillPack {
  readonly id: string
  readonly scope: SkillInstallScope
  readonly dir: string
  readonly contentHash: string
  readonly fileCount: number
  readonly hasScripts: boolean
}

export class SkillInstallError extends Error {
  constructor(
    readonly code: "SKILL_APPROVAL_REQUIRED" | "SKILL_INVALID_ID" | "SKILL_INVALID_SOURCE" | "SKILL_SECURITY_VIOLATION" | "SKILL_HASH_MISMATCH" | "SKILL_GIT_FAILED",
    message: string,
  ) {
    super(message)
    this.name = "SkillInstallError"
  }
}

export function skillsDirForScope(workspaceRoot: string, scope: SkillInstallScope, userRoot?: string): string {
  return scope === "user"
    ? (userRoot ?? join(homedir(), ".agents", "skills"))
    : join(workspaceRoot, ".agents", "skills")
}

export async function installSkillPack(options: {
  readonly id: string
  readonly source: SkillInstallSource
  readonly workspaceRoot: string
  readonly scope?: SkillInstallScope
  readonly userRoot?: string
  readonly approvalGranted: boolean
}): Promise<InstalledSkillPack> {
  if (options.approvalGranted !== true) {
    throw new SkillInstallError("SKILL_APPROVAL_REQUIRED", "approvalGranted must be true to install a skill")
  }
  validateSkillId(options.id)
  const scope: SkillInstallScope = options.scope ?? "project"
  const destRoot = skillsDirForScope(options.workspaceRoot, scope, options.userRoot)
  const destDir = join(destRoot, options.id)

  let tempDir: string | undefined
  try {
    let sourceDir: string
    if (options.source.kind === "local") {
      sourceDir = options.source.path
    } else if (options.source.kind === "git") {
      const url = validateSkillGitHttpsUrl(options.source.url)
      tempDir = await mkdtemp(join(tmpdir(), "runrail-skill-"))
      const cloneArgs = ["clone", "--depth", "1"]
      if (options.source.ref !== undefined && options.source.ref.trim().length > 0) {
        const ref = options.source.ref.trim()
        if (ref.startsWith("-") || /[\s\0]/.test(ref)) {
          throw new SkillInstallError("SKILL_INVALID_SOURCE", "Git ref is invalid")
        }
        cloneArgs.push("--branch", ref)
      }
      cloneArgs.push("--", url, tempDir)
      try {
        await execFileAsync("git", cloneArgs, { timeout: 30_000, maxBuffer: 1024 * 1024 })
      } catch (error) {
        throw new SkillInstallError(
          "SKILL_GIT_FAILED",
          error instanceof Error ? `Could not clone skill repository: ${error.message}` : "Could not clone skill repository",
        )
      }
      if (options.source.path !== undefined && options.source.path.trim().length > 0) {
        const sub = options.source.path.trim()
        if (sub.includes("..") || sub.startsWith("/") || sub.includes("\0")) {
          throw new SkillInstallError("SKILL_SECURITY_VIOLATION", "Skill subpath must stay inside repository")
        }
        sourceDir = join(tempDir, sub)
      } else {
        sourceDir = tempDir
      }
    } else {
      throw new SkillInstallError("SKILL_INVALID_SOURCE", "Skill source kind must be 'local' or 'git'")
    }

    const files = await collectSkillFiles(sourceDir)
    const hasSkillMd = files.some((file) => file.relPath === "SKILL.md")
    if (!hasSkillMd) {
      throw new SkillInstallError("SKILL_INVALID_SOURCE", "Skill pack must contain a SKILL.md file at its root")
    }

    const contentHash = computeContentHash(files)
    if (options.source.kind === "git" && options.source.expectedContentHash !== undefined) {
      if (options.source.expectedContentHash.toLowerCase() !== contentHash) {
        throw new SkillInstallError("SKILL_HASH_MISMATCH", "Skill content hash does not match expectedContentHash")
      }
    }

    const hasScripts = files.some((file) =>
      file.relPath.startsWith("scripts/") || SCRIPT_EXT_RE.test(file.relPath),
    )

    // Replace destination directory atomically-ish via clean recreate.
    await mkdir(destRoot, { recursive: true })
    await rm(destDir, { recursive: true, force: true })
    await mkdir(destDir, { recursive: true })
    for (const file of files) {
      const target = join(destDir, ...file.relPath.split("/"))
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, file.bytes)
    }

    return Object.freeze({
      id: options.id,
      scope,
      dir: destDir,
      contentHash,
      fileCount: files.length,
      hasScripts,
    })
  } finally {
    if (tempDir !== undefined) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

export async function uninstallSkillPack(options: {
  readonly id: string
  readonly workspaceRoot: string
  readonly scope?: SkillInstallScope
  readonly userRoot?: string
  readonly approvalGranted: boolean
}): Promise<{ readonly removed: boolean; readonly id: string; readonly scope: SkillInstallScope }> {
  if (options.approvalGranted !== true) {
    throw new SkillInstallError("SKILL_APPROVAL_REQUIRED", "approvalGranted must be true to uninstall a skill")
  }
  validateSkillId(options.id)
  const scope: SkillInstallScope = options.scope ?? "project"
  const destRoot = skillsDirForScope(options.workspaceRoot, scope, options.userRoot)
  const destDir = join(destRoot, options.id)
  try {
    const info = await lstat(destDir)
    if (info.isSymbolicLink()) {
      throw new SkillInstallError("SKILL_SECURITY_VIOLATION", "Refusing to remove symlinked skill directory")
    }
    await rm(destDir, { recursive: true, force: true })
    return { removed: true, id: options.id, scope }
  } catch (error) {
    if (error instanceof SkillInstallError) throw error
    if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return { removed: false, id: options.id, scope }
    }
    throw error
  }
}

function validateSkillId(id: string): void {
  if (!SKILL_ID_RE.test(id) || id.includes("..") || id.includes("/") || id.includes("\\")) {
    throw new SkillInstallError("SKILL_INVALID_ID", "Skill id is invalid")
  }
}

interface CollectedFile {
  readonly relPath: string
  readonly bytes: Buffer
}

async function collectSkillFiles(rootDir: string): Promise<readonly CollectedFile[]> {
  const collected: CollectedFile[] = []
  let totalBytes = 0

  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name === ".git") continue
      const fullPath = join(current, entry.name)
      const info = await lstat(fullPath)
      if (info.isSymbolicLink()) {
        throw new SkillInstallError("SKILL_SECURITY_VIOLATION", `Skill pack contains forbidden symlink: ${entry.name}`)
      }
      const rel = relative(rootDir, fullPath).split(sep).join("/")
      if (rel.startsWith("..") || rel.includes("/../") || rel.includes("\0")) {
        throw new SkillInstallError("SKILL_SECURITY_VIOLATION", "Skill pack contains invalid relative path")
      }
      if (info.isDirectory()) {
        await walk(fullPath)
      } else if (info.isFile()) {
        if (collected.length >= MAX_FILES) {
          throw new SkillInstallError("SKILL_INVALID_SOURCE", `Skill pack exceeds maximum of ${MAX_FILES} files`)
        }
        if (info.size > MAX_FILE_BYTES) {
          throw new SkillInstallError("SKILL_INVALID_SOURCE", `Skill file '${rel}' exceeds 2 MiB limit`)
        }
        const bytes = await readSkillFile(fullPath, rel, info)
        totalBytes += bytes.byteLength
        if (totalBytes > MAX_TOTAL_BYTES) {
          throw new SkillInstallError("SKILL_INVALID_SOURCE", "Skill pack exceeds 8 MiB total size limit")
        }
        collected.push({ relPath: rel, bytes })
      }
    }
  }

  const rootStat = await lstat(rootDir).catch(() => undefined)
  if (rootStat === undefined || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new SkillInstallError("SKILL_INVALID_SOURCE", "Skill source path must be a regular directory")
  }
  await walk(rootDir)
  collected.sort((a, b) => a.relPath.localeCompare(b.relPath))
  return collected
}

async function readSkillFile(path: string, relativePath: string, expected: Stats): Promise<Buffer> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const opened = await handle.stat()
    if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino) {
      throw new SkillInstallError("SKILL_SECURITY_VIOLATION", `Skill file '${relativePath}' changed while opening`)
    }
    if (opened.size > MAX_FILE_BYTES) {
      throw new SkillInstallError("SKILL_INVALID_SOURCE", `Skill file '${relativePath}' exceeds 2 MiB limit`)
    }
    const bytes = await handle.readFile()
    if (bytes.byteLength > MAX_FILE_BYTES) {
      throw new SkillInstallError("SKILL_INVALID_SOURCE", `Skill file '${relativePath}' exceeds 2 MiB limit`)
    }
    const current = await lstat(path)
    if (!current.isFile() || current.isSymbolicLink() || current.dev !== opened.dev || current.ino !== opened.ino) {
      throw new SkillInstallError("SKILL_SECURITY_VIOLATION", `Skill file '${relativePath}' changed while reading`)
    }
    return bytes
  } catch (error) {
    if (error instanceof SkillInstallError) throw error
    throw new SkillInstallError("SKILL_SECURITY_VIOLATION", `Skill file '${relativePath}' could not be read safely`)
  } finally {
    await handle?.close()
  }
}

function computeContentHash(files: readonly CollectedFile[]): string {
  const hash = createHash("sha256")
  for (const file of files) {
    hash.update(file.relPath, "utf8")
    hash.update("\0")
    hash.update(file.bytes)
    hash.update("\0")
  }
  return hash.digest("hex")
}
