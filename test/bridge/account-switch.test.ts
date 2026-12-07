import { describe, expect, test } from "bun:test"
import { FALLBACK_MODELS } from "../../src/acp/catalog.js"
import { isOwnCredentialEvent } from "../../src/bridge/access.js"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { BRIDGE_TEST_CWD, fakeBridgeContext } from "../helpers/bridge-context.js"

describe("which credential events are an account switch", () => {
  test.each([
    { name: "Antigravity's own", event: { data: { integrationID: "antigravity" } }, own: true },
    { name: "another provider's", event: { data: { integrationID: "github-copilot" } }, own: false },
    { name: "one that names no integration", event: { data: {} }, own: false },
    { name: "no event at all", event: undefined, own: false },
  ])("$name is an account switch: $own", ({ event, own }) => {
    expect(isOwnCredentialEvent(event)).toBe(own)
  })
})

describe("resetting the account state on a credential switch", () => {
  test("a new account inherits neither the previous tier nor its model list", async () => {
    const bridge = new SessionBridgeManager(fakeBridgeContext(), BRIDGE_TEST_CWD)
    ;(bridge as any).catalogStore.tier = { name: "Google AI Pro", id: "g1-pro-tier" }
    ;(bridge as any).catalogStore.catalog = [
      { id: "gemini-4-neon", name: "Neon", variants: [], defaultAcpModelId: "gemini-4-neon" },
    ]
    expect(bridge.getAccountTier()).toBeDefined()

    await bridge.resetAccountState()

    expect(bridge.getAccountTier()).toBeUndefined()
    // The built-in list until the new account's own is discovered: never the previous account's, never an empty picker.
    expect(bridge.getModels()).toBe(FALLBACK_MODELS)
    await bridge.disposeAll()
  })
})
