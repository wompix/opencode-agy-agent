import { describe, expect, test } from "bun:test"
import { AgyNotFoundError } from "../../src/acp/process.js"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext, providerErrorOf, runTurn } from "../helpers/bridge-context.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

describe("an agy failure reaches OpenCode as one it will not retry or re-run", () => {
  test("a failed prompt ends the turn with a 502 that says x-should-retry: false", async () => {
    const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir", {
      createProc: () =>
        fakeAcpProcess({
          prompt: async () => {
            throw new Error("prompt is too long: 1200000 tokens > 1048576 maximum context length")
          },
        }),
    })
    const error: any = providerErrorOf(await runTurn(bridge, "gemini-4-neon", "agy-failure", "go"))
    expect(error).toMatchObject({
      statusCode: 502,
      isRetryable: false,
      responseHeaders: { "x-should-retry": "false" },
      message: expect.stringContaining("prompt is too long"),
    })
    await bridge.disposeAll()
  })

  test("a missing agy binary is a non-retryable agy_unavailable stop that names the Antigravity CLI", async () => {
    const bridge: any = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir")
    bridge.ensureAcpSession = async () => {
      throw new AgyNotFoundError("/missing/agy")
    }
    const parts = await runTurn(bridge, "gemini-4-neon", "sess-missing", "hi")
    expect({
      error: providerErrorOf(parts),
      raw: parts.find((p) => p.type === "finish")?.finishReason?.raw,
      said: parts
        .filter((p) => p.type === "text-delta")
        .map((p) => p.delta)
        .join(""),
    }).toEqual({ error: undefined, raw: "agy_unavailable", said: expect.stringContaining("Antigravity CLI") })
    await bridge.disposeAll()
  })
})
