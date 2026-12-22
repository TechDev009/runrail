import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import {
  CODE_MODE_SDK_DTS,
  dispatchCodeModeRpc,
  type CodeModeHostHandlers,
  type CodeModeProposal,
} from "../../src/codemode/sdk.ts"
import {
  buildScrubbedFcgLspEnv,
  createLspCodeModeHandlers,
  FcgLspClient,
} from "../../src/lsp/fcg-lsp-client.ts"
import type { WorkspacePolicy } from "../../src/workspace/policy.ts"

const stubPolicy = {} as unknown as WorkspacePolicy

describe("FcgLspClient security & env scrubbing", () => {
  test("buildScrubbedFcgLspEnv strips ambient secrets and keeps allowlisted keys", () => {
    const env = buildScrubbedFcgLspEnv({
      PATH: "/usr/bin:/opt/homebrew/bin",
      HOME: "/Users/example",
      TMPDIR: "/tmp",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      OPENAI_API_KEY: "sk-openai-secret",
      GITHUB_TOKEN: "ghp_secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
    })

    expect(env.PATH).toBe("/usr/bin:/opt/homebrew/bin")
    expect(env.HOME).toBe("/Users/example")
    expect(env.TMPDIR).toBe("/tmp")
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.GITHUB_TOKEN).toBeUndefined()
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
  })

  test("FcgLspClient enforces frame size cap on oversized responses", async () => {
    const mockScript = `
      const reader = Bun.stdin.stream().getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (;;) {
          const nl = buf.indexOf("\\n");
          if (nl < 0) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const req = JSON.parse(line);
          if (req.method === "initialize") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true } }) + "\\n");
          } else if (req.method === "lsp/status") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { root: "x".repeat(4096), servers: [] } }) + "\\n");
          }
        }
      }
    `
    const client = new FcgLspClient({
      root: process.cwd(),
      command: [process.execPath, "-e", mockScript],
      maxFrameBytes: 512,
      requestTimeoutMs: 5000,
    })
    try {
      await expect(client.status()).rejects.toThrow("FCG_LSP_FRAME_TOO_LARGE")
    } finally {
      await client.shutdown()
    }
  })

  test("FcgLspClient completes initialize -> lsp/* -> shutdown over stdio NDJSON", async () => {
    const mockScript = `
      const reader = Bun.stdin.stream().getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (;;) {
          const nl = buf.indexOf("\\n");
          if (nl < 0) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const req = JSON.parse(line);
          if (req.method === "initialize") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "0.1" } }) + "\\n");
          } else if (req.method === "lsp/status") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { root: "/repo", servers: [{ language: "rust", server: "rust-analyzer", available: true, running: false }] } }) + "\\n");
          } else if (req.method === "lsp/definition") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: [{ path: req.params.path, line: req.params.line, col: req.params.col, end_line: req.params.line, end_col: req.params.col + 4 }] }) + "\\n");
          } else if (req.method === "lsp/renamePreview") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { new_name: req.params.newName, applied: false, total_files: 1, total_edits: 1, files: [{ path: req.params.path, edit_count: 1, old_hash: "aaa", new_hash: "bbb", diff: "--- a/src/lib.rs\\n+++ b/src/lib.rs\\n" }] } }) + "\\n");
          } else if (req.method === "shutdown") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: null }) + "\\n");
            process.exit(0);
          }
        }
      }
    `
    const client = new FcgLspClient({
      root: process.cwd(),
      command: [process.execPath, "-e", mockScript],
      requestTimeoutMs: 5000,
    })
    try {
      const status = await client.status()
      expect(status.servers).toHaveLength(1)
      expect(status.servers[0]?.server).toBe("rust-analyzer")

      const handlers = createLspCodeModeHandlers(client)
      const proposals: CodeModeProposal[] = []
      const defs = await dispatchCodeModeRpc("lsp.definition", ["src/lib.rs", 10, 4], stubPolicy, handlers, proposals)
      expect(defs).toEqual([{ path: "src/lib.rs", line: 10, col: 4, end_line: 10, end_col: 8 }])
      const preview = (await dispatchCodeModeRpc(
        "lsp.renamePreview",
        ["src/lib.rs", 10, 4, "renamed_fn"],
        stubPolicy,
        handlers,
        proposals,
      )) as { new_name: string; applied: boolean; total_files: number }
      expect(preview.new_name).toBe("renamed_fn")
      expect(preview.applied).toBe(false)
      expect(preview.total_files).toBe(1)
      expect(proposals).toHaveLength(0)
    } finally {
      await client.shutdown()
    }
  })
})

describe("CodeModeSDK lsp.* RPC dispatch", () => {
  test("CODE_MODE_SDK_DTS advertises read-only lsp namespace", () => {
    expect(CODE_MODE_SDK_DTS).toContain("lsp: {")
    expect(CODE_MODE_SDK_DTS).toContain("definition(")
    expect(CODE_MODE_SDK_DTS).toContain("callHierarchy(")
    expect(CODE_MODE_SDK_DTS).toContain("renamePreview(")
  })

  test("blocks sensitive paths across all path-taking lsp methods", async () => {
    const proposals: CodeModeProposal[] = []
    const handlers: CodeModeHostHandlers = {}
    for (const [method, params] of [
      ["lsp.definition", [".env", 1, 1]],
      ["lsp.references", [".ssh/id_rsa", 1, 1]],
      ["lsp.hover", ["vault.json", 1, 1]],
      ["lsp.diagnostics", ["secrets.json"]],
      ["lsp.symbols", ["keys/private.pem"]],
      ["lsp.callHierarchy", [".env.production", 1, 1, "both"]],
      ["lsp.renamePreview", [".env", 1, 1, "new_sym"]],
    ] as const) {
      await expect(dispatchCodeModeRpc(method, [...params], stubPolicy, handlers, proposals)).rejects.toThrow(
        "CODEMODE_SENSITIVE_PATH",
      )
    }
  })

  test("validates line/col bounds and callHierarchy direction", async () => {
    const proposals: CodeModeProposal[] = []
    const handlers: CodeModeHostHandlers = {}
    await expect(dispatchCodeModeRpc("lsp.definition", ["src/a.ts", 0, 1], stubPolicy, handlers, proposals)).rejects.toThrow(
      "line must be between",
    )
    await expect(dispatchCodeModeRpc("lsp.hover", ["src/a.ts", 1, 0], stubPolicy, handlers, proposals)).rejects.toThrow(
      "col must be between",
    )
    await expect(
      dispatchCodeModeRpc("lsp.callHierarchy", ["src/a.ts", 1, 1, "sideways"], stubPolicy, handlers, proposals),
    ).rejects.toThrow("direction must be")
  })

  test("caps hover markdown length to 24 KiB", async () => {
    const proposals: CodeModeProposal[] = []
    const handlers: CodeModeHostHandlers = {
      lspHover: async () => ({ markdown: "A".repeat(100_000) }),
    }
    const result = (await dispatchCodeModeRpc("lsp.hover", ["src/a.ts", 5, 2], stubPolicy, handlers, proposals)) as {
      markdown: string
    }
    expect(result.markdown.length).toBe(24 * 1024)
  })

  test("FcgLspClient normalizes fcg 0.6.0 status, hover, symbols, references, and call_hierarchy payloads", async () => {
    const mockScript = `
      const reader = Bun.stdin.stream().getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (;;) {
          const nl = buf.indexOf("\\n");
          if (nl < 0) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const req = JSON.parse(line);
          if (req.method === "initialize") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "1.0" } }) + "\\n");
          } else if (req.method === "lsp/status") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { workspace_root: "/repo", active_servers: 1, max_servers: 4, servers: [{ language: "rust", server_name: "rust-analyzer", available: true, running: true, binary_path: "/usr/bin/rust-analyzer", unhealthy: false }] } }) + "\\n");
          } else if (req.method === "lsp/hover") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { contents: "fn foo() -> usize", line: 12, end_line: 12 } }) + "\\n");
          } else if (req.method === "lsp/references") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: req.params.includeDeclaration === true ? [{ path: "src/lib.rs", line: 1, col: 1, end_line: 1, end_col: 4 }] : [] }) + "\\n");
          } else if (req.method === "lsp/symbols") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: [{ name: "foo", kind: "fn", path: "src/lib.rs", line: 10, end_line: 20 }] }) + "\\n");
          } else if (req.method === "lsp/call_hierarchy") {
            const edge = req.params.direction === "incoming"
              ? [{ name: "caller", kind: "fn", path: "src/main.rs", line: 5, col: 1, call_sites: [5] }]
              : [{ name: "callee", kind: "fn", path: "src/util.rs", line: 8, col: 1, call_sites: [14] }];
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: edge }) + "\\n");
          } else if (req.method === "shutdown") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: null }) + "\\n");
            process.exit(0);
          }
        }
      }
    `
    const client = new FcgLspClient({
      root: process.cwd(),
      command: [process.execPath, "-e", mockScript],
      requestTimeoutMs: 5000,
    })
    try {
      const status = await client.status()
      expect(status.root).toBe("/repo")
      expect(status.servers[0]?.server).toBe("rust-analyzer")
      expect(status.servers[0]?.binary).toBe("/usr/bin/rust-analyzer")

      const hover = await client.hover("src/lib.rs", 12, 1)
      expect(hover?.markdown).toBe("fn foo() -> usize")
      expect(hover?.range?.start_line).toBe(12)

      const refsExcluded = await client.references("src/lib.rs", 1, 1, { includeDeclaration: false })
      const refsIncluded = await client.references("src/lib.rs", 1, 1, { includeDeclaration: true })
      expect(refsExcluded).toHaveLength(0)
      expect(refsIncluded).toHaveLength(1)

      const syms = await client.symbols("src/lib.rs")
      expect(syms[0]?.col).toBe(1)
      expect(syms[0]?.end_col).toBe(1)

      const calls = await client.callHierarchy("src/lib.rs", 10, 1, "both")
      expect(calls.incoming[0]?.name).toBe("caller")
      expect(calls.outgoing[0]?.name).toBe("callee")
    } finally {
      await client.shutdown()
    }
  })

  test("live smoke test against built fcg 0.9.0 binary when available", async () => {
    const candidates = [
      process.env.RUNRAIL_FCG_BIN,
      resolve(process.cwd(), "../fast code graph/target/release/fcg"),
      resolve(process.cwd(), "../fast code graph/target/debug/fcg"),
    ].filter((p): p is string => typeof p === "string" && p.length > 0 && existsSync(p))
    const candidateBin = candidates[0]
    if (!candidateBin) return

    const { createDefaultCodeModeHandlers } = await import("../../src/lsp/fcg-client.ts")
    const handle = createDefaultCodeModeHandlers(process.cwd(), { fcgBin: candidateBin, requestTimeoutMs: 10_000 })
    try {
      const proposals: CodeModeProposal[] = []
      const hits = (await dispatchCodeModeRpc("fcg.find", ["resolveFcgBinary", { limit: 5 }], stubPolicy, handle.handlers, proposals)) as readonly { path: string }[]
      expect(hits.some((hit) => hit.path.includes("fcg-lsp-client.ts"))).toBe(true)

      const outlined = (await dispatchCodeModeRpc("fcg.outline", [["src/lsp/fcg-lsp-client.ts"], { depth: 2 }], stubPolicy, handle.handlers, proposals)) as { entries?: unknown[] }
      expect(Array.isArray(outlined.entries)).toBe(true)

      const explored = (await dispatchCodeModeRpc("fcg.explore", ["FcgLspClient", { maxEntries: 2, maxTokens: 400 }], stubPolicy, handle.handlers, proposals)) as { text: string }
      expect(explored.text.length).toBeGreaterThan(0)

      const sliced = (await dispatchCodeModeRpc("fcg.slice", ["src/lsp/fcg-lsp-client.ts", 1, 5], stubPolicy, handle.handlers, proposals)) as string
      expect(sliced).toContain("node:fs")

      const traced = (await dispatchCodeModeRpc("fcg.trace", ["createDefaultCodeModeHandlers", "resolveFcgBinary", { maxDepth: 4 }], stubPolicy, handle.handlers, proposals)) as readonly string[]
      expect(Array.isArray(traced)).toBe(true)

      const planned = (await dispatchCodeModeRpc("fcg.plan", ["resolveFcgBinary", { hops: 2 }], stubPolicy, handle.handlers, proposals)) as { target?: string }
      expect(typeof planned.target).toBe("string")

      const audited = (await dispatchCodeModeRpc("fcg.audit", [{ pathPrefix: "src/lsp", limit: 10 }], stubPolicy, handle.handlers, proposals)) as { files_scanned?: number }
      expect(typeof audited.files_scanned).toBe("number")

      const cloned = (await dispatchCodeModeRpc("fcg.clones", [{ pathPrefix: "src/lsp", limit: 5 }], stubPolicy, handle.handlers, proposals)) as { files_scanned?: number }
      expect(typeof cloned.files_scanned).toBe("number")

      const queried = (await dispatchCodeModeRpc("fcg.query", ["resolveFcgBinary($ENV)", { pathPrefix: "src/lsp", limit: 10 }], stubPolicy, handle.handlers, proposals)) as { files_scanned?: number }
      expect(typeof queried.files_scanned).toBe("number")

      const preview = (await dispatchCodeModeRpc(
        "fcg.editBatch",
        [[{ target: "src/lsp/fcg-lsp-client.ts#resolveFcgBinary", op: "insert-before", body: "// preview\n" }]],
        stubPolicy,
        handle.handlers,
        proposals,
      )) as { applied: boolean; totalOps: number; diff: string }
      expect(preview.applied).toBe(false)
      expect(preview.totalOps).toBe(1)
      expect(preview.diff).toContain("+// preview")

      const status = (await dispatchCodeModeRpc("lsp.status", [], stubPolicy, handle.handlers, proposals)) as { root: string; servers: readonly { server: string }[] }
      expect(status.root.length).toBeGreaterThan(0)
      expect(status.servers.length).toBeGreaterThan(0)
      expect(status.servers[0]?.server.length).toBeGreaterThan(0)
    } finally {
      await handle.close()
    }
  })
})
