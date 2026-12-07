import { describe, expect, test } from "bun:test"
import { buildUsage } from "../../src/bridge/stream.js"

describe("the usage OpenCode is given", () => {
  test("the input total is the reported total minus output", () => {
    expect(buildUsage({ totalTokens: 100, outputTokens: 30 } as any).inputTokens.total).toBe(70)
  })

  test("a total below the output count is not taken as a negative input", () => {
    const usage = buildUsage({ totalTokens: 10, outputTokens: 50 } as any)
    expect(usage.inputTokens.total).toBeUndefined()
    expect(usage.inputTokens.noCache).toBeUndefined()
  })

  test("then the context size agy reported stands in for the input", () => {
    expect(buildUsage({ totalTokens: 10, outputTokens: 50 } as any, 4000).inputTokens.total).toBe(4000)
  })
})
