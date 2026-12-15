import { expect, test } from "bun:test"
import type { NativeModelRequest } from "@nifrajs/coding-agent"
import { createContentModelPort, isImageMediaType, isRunrailContentPart, type RunrailContentPart, type RunrailContentModelRequest } from "../../src/model/content.ts"

const image = { kind: "image", path: "images/picture.png", mediaType: "image/png", dataBase64: "aGVsbG8=", bytes: 5 } as const
const binary = { kind: "binary", mediaType: "application/pdf", dataBase64: "JVBERi0=", bytes: 5 } as const

function request(messages: NativeModelRequest["messages"] = [{ role: "user", text: "review" }]): NativeModelRequest {
  return { sessionId: "content-test", cwd: "/tmp", messages, tools: [], signal: new AbortController().signal }
}

test("content-part guards accept text, file, supported images, and binary parts, and reject malformed shapes", () => {
  for (const type of ["image/gif", "image/jpeg", "image/png", "image/webp"]) expect(isImageMediaType(type)).toBe(true)
  for (const type of ["image/svg+xml", "text/plain", "", null, 12]) expect(isImageMediaType(type)).toBe(false)

  for (const part of [
    { kind: "text", text: "hello" },
    { kind: "file", path: "notes.txt", text: "contents", mediaType: "text/plain" },
    image,
    binary,
  ]) expect(isRunrailContentPart(part)).toBe(true)

  for (const part of [
    null,
    [],
    {},
    { kind: "unknown", text: "x" },
    { kind: "text", text: 1 },
    { kind: "file", path: 1, text: "contents" },
    { ...image, mediaType: "image/svg+xml" },
    { ...image, bytes: "5" },
    { ...image, dataBase64: undefined },
    { ...binary, mediaType: 1 },
    { ...binary, bytes: undefined },
  ]) expect(isRunrailContentPart(part)).toBe(false)
})

test("the content bridge snapshots attachments for turns and omits them for steer messages", () => {
  const parts: RunrailContentPart[] = [{ kind: "text", text: "prompt" }, image, binary]
  const seen: RunrailContentModelRequest[] = []
  const inner = {
    complete: (value: RunrailContentModelRequest) => {
      seen.push(value)
      return { type: "text" as const, text: "ok" }
    },
  }
  const port = createContentModelPort(inner, () => parts)

  expect(port.complete(request())).toEqual({ type: "text", text: "ok" })
  expect(seen[0]?.parts).toEqual(parts)
  expect(seen[0]?.parts).not.toBe(parts)
  expect(Object.isFrozen(seen[0]?.parts)).toBe(true)

  const steer = {
    ...request(),
    messages: [{ role: "user", text: "one more thing", steer: true }],
  } as unknown as NativeModelRequest
  port.complete(steer)
  expect(seen[1]?.parts).toEqual([])
})

test("the content bridge does not send prepared file bytes both inline and as a file part", () => {
  const file = { kind: "file", path: "notes.txt", text: "UNIQUE_FILE_MARKER", mediaType: "text/plain" } as const
  const seen: RunrailContentModelRequest[] = []
  const inner = {
    complete: (value: RunrailContentModelRequest) => {
      seen.push(value)
      return { type: "text" as const, text: "ok" }
    },
  }
  const port = createContentModelPort(inner, () => [{ kind: "text", text: "inspect @notes.txt" }, file])
  const prepared = "inspect @notes.txt\n\n[Runrail file reference: notes.txt]\nUNIQUE_FILE_MARKER\n[End file reference]"

  port.complete({ ...request(), messages: [{ role: "user", text: prepared }] })

  expect(seen[0]?.messages.at(-1)?.text).toBe("inspect @notes.txt")
  expect(seen[0]?.parts).toEqual([{ kind: "text", text: "inspect @notes.txt" }, file])
})
