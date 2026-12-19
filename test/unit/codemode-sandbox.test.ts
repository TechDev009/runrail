import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runCodeMode, validateCodeModeScript } from "../../src/codemode/runner.ts"
import { createCodeModeTool } from "../../src/tools/code-mode.ts"
import { describeToolCall } from "../../src/tools/presentation.ts"
import { createWorkspacePolicy, type WorkspacePolicy } from "../../src/workspace/policy.ts"

describe("Code-Mode isolated worker sandbox", () => {
  let root: string
  let policy: WorkspacePolicy

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "runrail-codemode-"))
    await writeFile(join(root, "hello.ts"), "export const greeting = 'hello'\nexport const answer = 42\n", "utf8")
    policy = await createWorkspacePolicy(root)
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  test("executes typed SDK queries, logs, and queues mutating proposals without executing them", async () => {
    const result = await runCodeMode({
      policy,
      handlers: {
        fcgFind: async (query) => [{ symbol: query, kind: "const", path: "hello.ts", line: 1 }],
        buffersList: async () => [{ id: "hello.ts", kind: "file_slice", label: "hello.ts" }],
      },
      script: `
        const hits = await sdk.fcg.find("greeting");
        const slice = await sdk.fcg.slice("hello.ts", 1, 2);
        const bufs = await sdk.buffers.list();
        const prop = await sdk.buffers.proposePatch("hello.ts", "export const greeting = 'hi'\\n", "update greeting");
        const cmd = await sdk.worktree.proposeCommand("bun", ["test"], "verify change");
        console.log("found", hits.length, bufs.length);
        return { hits, slice, prop, cmd };
      `,
    })

    expect(result.ok).toBe(true)
    expect(result.timedOut).toBe(false)
    expect(result.rpcCalls).toBe(5)
    expect(result.logs).toEqual(["[log] found 1 1"])
    expect(result.proposals).toHaveLength(2)
    expect(result.proposals[0]).toEqual({
      kind: "patch",
      path: "hello.ts",
      content: "export const greeting = 'hi'\n",
      rationale: "update greeting",
      requiresApproval: true,
    })
    expect(result.proposals[1]).toEqual({
      kind: "command",
      program: "bun",
      args: ["test"],
      rationale: "verify change",
      requiresApproval: true,
    })
    // Workspace file must remain untouched!
    expect(await policy.read("hello.ts")).toBe("export const greeting = 'hello'\nexport const answer = 42\n")
  })

  test("blocks raw fs, net, env, Bun, and dynamic code-gen primitives", () => {
    const forbiddenScripts = [
      `import fs from "node:fs"; return fs.readFileSync("/etc/passwd");`,
      `const fs = require("fs"); return fs;`,
      `return await fetch("https://example.com");`,
      `return process.env.ANTHROPIC_API_KEY;`,
      `return Bun.spawn(["id"]);`,
      `return eval("1+1");`,
      `return new Function("return 1")();`,
      `return new WebSocket("ws://localhost:8080");`,
    ]
    for (const script of forbiddenScripts) {
      expect(() => validateCodeModeScript(script)).toThrow(/Sandbox blocked script/)
    }
  })

  test("scrubbed environment and runtime global lockdown hide ambient secrets", async () => {
    const prevSecret = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = "sk-ant-secret-test-value"
    try {
      const result = await runCodeMode({
        policy,
        script: `
          return {
            hasFetch: typeof globalThis["fet" + "ch"],
            hasProcess: typeof globalThis["pro" + "cess"],
            hasBunSpawn: typeof globalThis["B" + "un"]?.spawn,
            hasApiKey: typeof globalThis["B" + "un"]?.env?.ANTHROPIC_API_KEY,
            hasWebSocket: typeof globalThis["Web" + "Socket"],
            hasFunction: typeof globalThis["Func" + "tion"],
            hasWorker: typeof globalThis["Wor" + "ker"],
          };
        `,
      })
      expect(result.ok).toBe(true)
      expect(result.result).toEqual({
        hasFetch: "undefined",
        hasProcess: "undefined",
        hasBunSpawn: "undefined",
        hasApiKey: "undefined",
        hasWebSocket: "undefined",
        hasFunction: "undefined",
        hasWorker: "undefined",
      })
    } finally {
      if (prevSecret === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = prevSecret
    }
  })

  test("terminates infinite loops at wall-clock timeout", async () => {
    const result = await runCodeMode({
      policy,
      timeoutMs: 200,
      script: `while (true) {}`,
    })
    expect(result.ok).toBe(false)
    expect(result.timedOut).toBe(true)
    expect(result.errorCode).toBe("CODEMODE_TIMEOUT")
  })

  test("enforces max host RPC call cap (64 max, configurable lower)", async () => {
    const result = await runCodeMode({
      policy,
      maxRpcCalls: 3,
      script: `
        for (let i = 0; i < 5; i++) {
          await sdk.buffers.list();
        }
        return "done";
      `,
    })
    expect(result.ok).toBe(false)
    expect(result.errorCode).toBe("CODEMODE_RPC_LIMIT")
    expect(result.rpcCalls).toBe(4)
  })

  test("enforces payload size cap", async () => {
    const result = await runCodeMode({
      policy,
      maxPayloadBytes: 2048,
      script: `return "x".repeat(4096);`,
    })
    expect(result.ok).toBe(false)
    expect(result.truncated).toBe(true)
    expect(result.errorCode).toBe("CODEMODE_PAYLOAD_LIMIT")
  })

  test("code_mode NativeTool has requiresApproval=false and formats presentation", async () => {
    const tool = createCodeModeTool(policy)
    expect(tool.name).toBe("code_mode")
    expect(tool.requiresApproval).toBe(false)
    const pres = describeToolCall("code_mode", { script: "return await sdk.buffers.list();" })
    expect(pres.tool).toBe("code_mode")
    expect(pres.title).toBe("Run Code-Mode script")
    expect(pres.content).toBe("return await sdk.buffers.list();")
  })

  test("blocks prototype-chain Function escapes, remaining Bun APIs, Buffer, and sensitive paths via SDK", async () => {
    await writeFile(join(root, ".env"), "SECRET_KEY=supersecret\n", "utf8")

    const escapeProbe = await runCodeMode({
      policy,
      script: `
        const b = globalThis["B" + "un"];
        return {
          fnCtor: typeof (({}).constructor.constructor),
          asyncCtor: typeof ((async () => {}).constructor),
          genCtor: typeof ((function* () {}).constructor),
          bunWhich: typeof b?.which,
          bunOpenInEditor: typeof b?.openInEditor,
          bunDnsLookup: typeof b?.dns?.lookup,
          bunUdp: typeof b?.udpSocket,
          bunResolveSync: typeof b?.resolveSync,
          buffer: typeof globalThis["Buf" + "fer"],
        };
      `,
    })
    expect(escapeProbe.ok).toBe(true)
    expect(escapeProbe.result).toEqual({
      fnCtor: "undefined",
      asyncCtor: "undefined",
      genCtor: "undefined",
      bunWhich: "undefined",
      bunOpenInEditor: "undefined",
      bunDnsLookup: "undefined",
      bunUdp: "undefined",
      bunResolveSync: "undefined",
      buffer: "undefined",
    })

    const secretRead = await runCodeMode({
      policy,
      script: `return await sdk.buffers.read(".env");`,
    })
    expect(secretRead.ok).toBe(false)
    expect(secretRead.error).toContain("CODEMODE_SENSITIVE_PATH")

    const secretPatch = await runCodeMode({
      policy,
      script: `return await sdk.buffers.proposePatch(".env", "X=1", "overwrite env");`,
    })
    expect(secretPatch.ok).toBe(false)
    expect(secretPatch.error).toContain("CODEMODE_SENSITIVE_PATH")
  })

  test("supports fcg.explore and preview-only fcg.editBatch with bounds and sensitive-path checks", async () => {
    const result = await runCodeMode({
      policy,
      handlers: {
        fcgExplore: async (query, opts) => ({
          query,
          text: `explore:${query}:${opts?.maxTokens ?? 0}`,
          truncated: false,
        }),
        fcgEditBatch: async (ops, opts) => ({
          applied: false,
          totalOps: ops.length,
          diff: `diff:${ops[0]?.target}:${opts?.check === true}`,
          diagnostics: "diagnostics: ok (0 new errors)",
        }),
      },
      script: `
        const ex = await sdk.fcg.explore("greeting", { maxTokens: 1200 });
        const batch = await sdk.fcg.editBatch(
          [{ target: "hello.ts#greeting", op: "replace", body: "export const greeting = 'yo'" }],
          { check: true }
        );
        return { ex, batch };
      `,
    })
    expect(result.ok).toBe(true)
    expect(result.result).toEqual({
      ex: { query: "greeting", text: "explore:greeting:1200", truncated: false },
      batch: {
        applied: false,
        totalOps: 1,
        diff: "diff:hello.ts#greeting:true",
        diagnostics: "diagnostics: ok (0 new errors)",
      },
    })

    const secretBatch = await runCodeMode({
      policy,
      script: `return await sdk.fcg.editBatch([{ target: ".env#SECRET", op: "delete" }]);`,
    })
    expect(secretBatch.ok).toBe(false)
    expect(secretBatch.error).toContain("CODEMODE_SENSITIVE_PATH")

    const tooManyOps = await runCodeMode({
      policy,
      script: `
        const ops = Array.from({ length: 33 }, (_, i) => ({ target: "hello.ts#sym" + i, op: "delete" }));
        return await sdk.fcg.editBatch(ops);
      `,
    })
    expect(tooManyOps.ok).toBe(false)
    expect(tooManyOps.error).toContain("at most 32 ops")
  })
})
