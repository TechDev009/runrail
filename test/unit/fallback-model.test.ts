import { expect, test } from "bun:test"
import type { NativeModelChunk, NativeModelPort } from "@nifrajs/coding-agent"
import { createFallbackModelPort, FallbackModelPort } from "../../src/model/fallback.ts"

test("fallback model retries a failed decision before any tool response", async () => {
  let primaryCalls = 0
  let fallbackCalls = 0
  const port = new FallbackModelPort(
    { complete: () => { primaryCalls += 1; throw new Error("primary unavailable") } },
    { complete: () => { fallbackCalls += 1; return { type: "tool", name: "read_file", input: { path: "index.ts" } } } },
  )
  const chunks = []
  for await (const chunk of port.complete({
    sessionId: "s",
    cwd: "/tmp",
    messages: [{ role: "user", text: "inspect" }],
    tools: [],
    signal: new AbortController().signal,
  })) chunks.push(chunk)
  expect(chunks).toEqual([{ type: "response", response: { type: "tool", name: "read_file", input: { path: "index.ts" } } }])
  expect({ primaryCalls, fallbackCalls }).toEqual({ primaryCalls: 1, fallbackCalls: 1 })
})


function modelRequest(signal = new AbortController().signal) {
  return {
    sessionId: "s",
    cwd: "/tmp",
    messages: [{ role: "user" as const, text: "inspect" }],
    tools: [],
    signal,
  }
}

async function collect(port: NativeModelPort, signal?: AbortSignal): Promise<unknown[]> {
  const result = port.complete(modelRequest(signal))
  const chunks: unknown[] = []
  if (isAsyncIterable(result)) {
    for await (const chunk of result) chunks.push(chunk)
  } else {
    chunks.push({ type: "response", response: await result })
  }
  return chunks
}

function isAsyncIterable(value: unknown): value is AsyncIterable<NativeModelChunk> {
  return value !== null && typeof value === "object" && Symbol.asyncIterator in value && typeof value[Symbol.asyncIterator] === "function"
}

test("the factory returns a successful non-streaming primary response without calling fallback", async () => {
  let fallbackCalls = 0
  const response = { type: "text" as const, text: "primary response" }
  const primary: NativeModelPort = { complete: () => response }
  const fallback: NativeModelPort = {
    complete: () => {
      fallbackCalls += 1
      return { type: "text", text: "fallback response" }
    },
  }
  const port = createFallbackModelPort(primary, fallback)

  expect(await collect(port)).toEqual([{ type: "response", response }])
  expect(fallbackCalls).toBe(0)
})

test("a successful primary stream is passed through without calling the fallback", async () => {
  let fallbackCalls = 0
  const primary: NativeModelPort = {
    complete: () => (async function* (): AsyncGenerator<NativeModelChunk> {
      yield { type: "text_delta", text: "working" }
      yield { type: "response", response: { type: "text", text: "done" } }
    })(),
  }
  const fallback: NativeModelPort = { complete: () => { fallbackCalls += 1; return { type: "text", text: "fallback" } } }
  const port = new FallbackModelPort(primary, fallback)

  expect(await collect(port)).toEqual([
    { type: "text_delta", text: "working" },
    { type: "response", response: { type: "text", text: "done" } },
  ])
  expect(fallbackCalls).toBe(0)
})

test("a primary stream that fails after emitting a chunk is not retried", async () => {
  const failure = new Error("stream ended unexpectedly")
  let fallbackCalls = 0
  const primary: NativeModelPort = {
    complete: () => (async function* (): AsyncGenerator<NativeModelChunk> {
      yield { type: "text_delta", text: "partial" }
      throw failure
    })(),
  }
  const fallback: NativeModelPort = { complete: () => { fallbackCalls += 1; return { type: "tool", name: "write_file", input: {} } } }
  const port = new FallbackModelPort(primary, fallback)
  const emitted: unknown[] = []
  const consuming = (async () => {
    for await (const chunk of port.complete(modelRequest())) emitted.push(chunk)
  })()

  await expect(consuming).rejects.toBe(failure)
  expect(emitted).toEqual([{ type: "text_delta", text: "partial" }])
  expect(fallbackCalls).toBe(0)
})

test("an aborted request or a negative fallback predicate preserves the primary failure", async () => {
  const failure = new Error("primary unavailable")
  let fallbackCalls = 0
  const primary: NativeModelPort = { complete: () => { throw failure } }
  const fallback: NativeModelPort = { complete: () => { fallbackCalls += 1; return { type: "text", text: "fallback" } } }

  const controller = new AbortController()
  controller.abort()
  await expect(collect(new FallbackModelPort(primary, fallback), controller.signal)).rejects.toBe(failure)
  expect(fallbackCalls).toBe(0)

  let predicateCalls = 0
  const request = modelRequest()
  const guarded = new FallbackModelPort(primary, fallback, {
    shouldFallback: (error, seenRequest) => {
      predicateCalls += 1
      expect(error).toBe(failure)
      expect(seenRequest).toBe(request)
      return false
    },
  })
  const consuming = (async () => {
    for await (const _chunk of guarded.complete(request)) { /* no chunk is expected */ }
  })()
  await expect(consuming).rejects.toBe(failure)
  expect(predicateCalls).toBe(1)
  expect(fallbackCalls).toBe(0)
})

test("a selected fallback may stream its response, and usage prefers primary before fallback", async () => {
  const primaryUsage = { inputTokens: 2 }
  const fallbackUsage = { inputTokens: 4 }
  let fallbackCalls = 0
  const primary: NativeModelPort & { takeUsage(): unknown } = {
    complete: () => { throw new Error("primary unavailable") },
    takeUsage: () => undefined,
  }
  const fallback: NativeModelPort & { takeUsage(): unknown } = {
    complete: () => {
      fallbackCalls += 1
      return (async function* (): AsyncGenerator<NativeModelChunk> {
        yield { type: "text_delta", text: "fallback" }
        yield { type: "response", response: { type: "text", text: "recovered" } }
      })()
    },
    takeUsage: () => fallbackUsage,
  }
  const port = new FallbackModelPort(primary, fallback)
  expect(await collect(port)).toEqual([
    { type: "text_delta", text: "fallback" },
    { type: "response", response: { type: "text", text: "recovered" } },
  ])
  expect(fallbackCalls).toBe(1)
  expect(port.takeUsage()).toBe(fallbackUsage)

  const primaryWithUsage: NativeModelPort & { takeUsage(): unknown } = { complete: () => ({ type: "text", text: "ok" }), takeUsage: () => primaryUsage }
  expect(new FallbackModelPort(primaryWithUsage, fallback).takeUsage()).toBe(primaryUsage)
})
