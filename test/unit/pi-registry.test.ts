import { afterEach, expect, test } from "bun:test"
import { installPiPackage, normalizePiPackageSource, searchPiRegistry, uninstallPiPackage } from "../../src/plugins/pi/registry.ts"

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

function mockFetch(handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): void {
  globalThis.fetch = Object.assign(handler, { preconnect: originalFetch.preconnect })
}

test("Pi package sources allow bounded npm specs and remote git URLs only", () => {
  expect(normalizePiPackageSource("@pi/extension@1.2.3")).toBe("npm:@pi/extension@1.2.3")
  expect(normalizePiPackageSource("git:https://github.com/example/pi-extension.git")).toBe("git:https://github.com/example/pi-extension.git")
  expect(() => normalizePiPackageSource("npm:extension && touch /tmp/runrail")).toThrow()
  expect(() => normalizePiPackageSource("git:file:///etc/passwd")).toThrow()
  expect(() => normalizePiPackageSource("--help")).toThrow()
})

test("Pi package installation refuses to start without explicit approval", async () => {
  await expect(installPiPackage({ workspaceRoot: "/tmp", source: "npm:@pi/extension", approvalGranted: false })).rejects.toMatchObject({
    code: "PI_RESOURCE_INVALID",
  })
})

test("Pi package removal refuses to start without explicit approval", async () => {
  await expect(uninstallPiPackage({
    workspaceRoot: "/tmp",
    source: "npm:@pi/extension",
    scope: "project",
    approvalGranted: false,
  })).rejects.toMatchObject({ code: "PI_RESOURCE_INVALID" })
})

test("Pi registry search parses and bounds untrusted npm metadata", async () => {
  mockFetch(async (input) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(input)
    expect(url.origin + url.pathname).toBe("https://registry.npmjs.org/-/v1/search")
    expect(url.searchParams.get("size")).toBe("20")
    return new Response(JSON.stringify({
      total: 7,
      objects: [
        {
          package: {
            name: "@pi/extension",
            version: "1.2.3",
            description: `Useful\n${"x".repeat(1_100)}`,
            publisher: { username: "author" },
            keywords: ["pi-package", "x".repeat(65)],
            links: {
              npm: "https://www.npmjs.com/package/@pi/extension",
              homepage: "javascript:alert(1)",
            },
          },
        },
        { package: { name: "not a package", version: "1.0.0" } },
      ],
    }), { headers: { "content-type": "application/json" } })
  })

  const result = await searchPiRegistry()
  expect(result.total).toBe(7)
  expect(result.packages).toHaveLength(1)
  expect(result.packages[0]).toMatchObject({
    name: "@pi/extension",
    version: "1.2.3",
    description: `Useful ${"x".repeat(1_017)}`,
    author: "author",
    keywords: ["pi-package"],
    links: { npm: "https://www.npmjs.com/package/@pi/extension" },
  })
})

test("Pi registry search rejects malformed and oversized responses", async () => {
  mockFetch(async () => new Response("{\"objects\":null}"))
  await expect(searchPiRegistry()).rejects.toMatchObject({ code: "PI_RESOURCE_INVALID" })

  mockFetch(async () => new Response("x".repeat(1_000_001)))
  await expect(searchPiRegistry()).rejects.toMatchObject({ code: "PI_RESOURCE_LIMIT" })
})

test("Pi registry search rejects invalid query and pagination values", async () => {
  await expect(searchPiRegistry({ query: "bad\nquery" })).rejects.toMatchObject({ code: "PI_RESOURCE_INVALID" })
  await expect(searchPiRegistry({ size: 51 })).rejects.toMatchObject({ code: "PI_RESOURCE_INVALID" })
  await expect(searchPiRegistry({ from: Number.POSITIVE_INFINITY })).rejects.toMatchObject({ code: "PI_RESOURCE_INVALID" })
})
