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

  test("caps hover markdown length to 64 KiB", async () => {
    const proposals: CodeModeProposal[] = []
    const handlers: CodeModeHostHandlers = {
      lspHover: async () => ({ markdown: "A".repeat(100_000) }),
    }
    const result = (await dispatchCodeModeRpc("lsp.hover", ["src/a.ts", 5, 2], stubPolicy, handlers, proposals)) as {
      markdown: string
    }
    expect(result.markdown.length).toBe(64 * 1024)
  })

  test("live smoke test against built fcg binary when available", async () => {
    const candidateBin = resolve(process.cwd(), "../fast code graph/target/debug/fcg")
    if (!existsSync(candidateBin)) return

    const client = new FcgLspClient({
      root: resolve(process.cwd(), "../fast code graph"),
      fcgBin: candidateBin,
      requestTimeoutMs: 10_000,
    })
    try {
      const status = await client.status()
      expect(status.servers.length).toBeGreaterThan(0)
    } finally {
      await client.shutdown()
    }
  })
})
