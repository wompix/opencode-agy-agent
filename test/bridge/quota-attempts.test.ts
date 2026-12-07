import { describe, expect, test } from "bun:test"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { BRIDGE_TEST_CWD, fakeBridgeContext, providerErrorOf, runTurn } from "../helpers/bridge-context.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

describe("a quota error is one attempt, never a loop", () => {
  const SESSION = "ses-quota"

  async function afterQuotaStop() {
    const proc = fakeAcpProcess({
      sessionId: "acp-quota-1",
      prompt: new Error("RESOURCE_EXHAUSTED (code 429): Individual quota reached"),
    })
    const bridge = new SessionBridgeManager(fakeBridgeContext(), BRIDGE_TEST_CWD, { createProc: () => proc })
    const parts = await runTurn(bridge, "gemini-4-neon", SESSION, "hello")
    return { bridge, proc, parts }
  }

  test("the turn reports the limit once, as OpenCode's own quota error, instead of hanging", async () => {
    const { bridge, proc, parts } = await afterQuotaStop()
    expect(proc._state.prompts).toHaveLength(1)
    expect(providerErrorOf(parts)).toMatchObject({ statusCode: 402, isRetryable: false })
    expect(providerErrorOf(parts)?.message).toContain("Individual quota reached")
    await bridge.disposeAll()
  })

  test("it is not turned into a local block: the vendor owns the quota window", async () => {
    const { bridge } = await afterQuotaStop()
    expect(bridge.getAccessBlock()).toBeUndefined()
    await bridge.disposeAll()
  })

  test("a follow-up reaches the vendor again, rather than being refused by an invented local timer", async () => {
    const { bridge, proc } = await afterQuotaStop()
    await runTurn(bridge, "gemini-4-neon", SESSION, "again")
    expect(proc._state.prompts).toHaveLength(2)
    await bridge.disposeAll()
  })
})
