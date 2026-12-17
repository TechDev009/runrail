import { constants, type Stats } from "node:fs"
import { open } from "node:fs/promises"

const CHUNK_BYTES = 64 * 1024

export interface RegularFileRead {
  readonly bytes: Buffer
  readonly info: Stats
  readonly truncated: boolean
}

/** Opens once, verifies the opened object, and reads no more than maxBytes plus one byte. */
export async function readRegularFile(
  path: string,
  maxBytes: number,
  validate?: (info: Stats) => void,
): Promise<RegularFileRead> {
  validateLimit(maxBytes)
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new TypeError("path is not a regular file")
    validate?.(info)
    const result = await readPrefix(handle, maxBytes)
    return { bytes: result.bytes, info, truncated: info.size > maxBytes || result.truncated }
  } finally {
    await handle.close()
  }
}

function validateLimit(maxBytes: number): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes >= Number.MAX_SAFE_INTEGER)
    throw new RangeError("file read limit is invalid")
}

async function readPrefix(handle: Awaited<ReturnType<typeof open>>, maxBytes: number): Promise<{ readonly bytes: Buffer; readonly truncated: boolean }> {
  const chunks: Buffer[] = []
  let total = 0
  while (total <= maxBytes) {
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, maxBytes + 1 - total))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
    if (bytesRead === 0) break
    total += bytesRead
    chunks.push(buffer.subarray(0, bytesRead))
  }
  const all = Buffer.concat(chunks, total)
  return total > maxBytes
    ? { bytes: all.subarray(0, maxBytes), truncated: true }
    : { bytes: all, truncated: false }
}
