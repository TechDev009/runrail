import { expect, test } from "bun:test"
import { modelToolDescriptions, toolInputSchema } from "../../src/tools/schemas.ts"

test("model tool descriptions are normalized and bounded across the complete tool list", () => {
  const descriptions = modelToolDescriptions(["  first\nline  ", "x".repeat(10_000), "last"])

  expect(descriptions[0]).toBe("first line")
  expect(descriptions[1]?.length).toBeLessThanOrEqual(2_048)
  expect(descriptions[1]).toContain("[truncated]")
  expect(descriptions[2]).toBe("last")
  expect(descriptions.join("").length).toBeLessThanOrEqual(32 * 1024)
  expect(toolInputSchema("read_file")).toMatchObject({ type: "object" })
})
