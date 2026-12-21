import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { MemoryCredentialVault } from "../../src/auth/index.ts"
import { createNativeControlRuntime } from "../../src/control-native.ts"
import { McpOAuth } from "../../src/mcp/oauth.ts"

describe("absolute storage roots", () => {
  test("accepts absolute paths in the host platform format across native stores", () => {
    const root = join(tmpdir(), `runrail-roots-${randomUUID()}`)
    const vault = new MemoryCredentialVault()

    expect(() => new McpOAuth({ vault, root: join(root, "accounts") })).not.toThrow()
    expect(() =>
      createNativeControlRuntime({
        stateRoot: join(root, "native"),
        workspaceRoot: root,
        projectId: "absolute-root-project",
        ownerId: "absolute-root-owner",
        accountsRoot: join(root, "accounts"),
        credentialVault: vault,
        signInFlows: [],
      }),
    ).not.toThrow()
  })
})
