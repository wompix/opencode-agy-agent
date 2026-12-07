import { describe, expect, test } from "bun:test"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext, providerErrorOf, runTurn } from "../helpers/bridge-context.js"

describe("a language model used after the bridge was disposed", () => {
  test("ends its stream as a non-retryable plugin_disposed stop, not an error", async () => {
    const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir")
    const cached = bridge.createLanguageModel("gemini-4-neon")
    expect(bridge.getAccessBlock()).toBeUndefined()

    await bridge.disposeAll()

    const parts = await runTurn({ createLanguageModel: () => cached }, "gemini-4-neon", "sess-1", "hello")
    expect({
      error: providerErrorOf(parts),
      finish: parts.find((p) => p.type === "finish")?.finishReason,
    }).toMatchObject({
      error: undefined,
      finish: { unified: "stop", raw: "plugin_disposed" },
    })
  })
})
