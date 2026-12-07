import { afterEach, describe, expect, test } from "bun:test"
import type { AcpDiscoveredModel } from "../../src/acp/protocol.js"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext } from "../helpers/bridge-context.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

afterEach(() => resetSharedCatalogForTests())

const TIER = { name: "Google AI Pro", id: "g1-pro-tier" }
const NEON: AcpDiscoveredModel = {
  id: "gemini-4-neon",
  name: "gemini-4-neon",
  variants: [],
  defaultAcpModelId: "gemini-4-neon",
}

/** One plugin load, doing what src/index.ts does at startup. Discovery reports `tier` like agy's session/new. */
async function load(discoveries: number[], storage: Record<string, unknown> | undefined, tier?: typeof TIER) {
  let bridge: SessionBridgeManager | undefined
  bridge = new SessionBridgeManager(fakeBridgeContext(storage), "/tmp/acp-test-dir", {
    createProc: () => fakeAcpProcess(),
    discoverModels: async () => {
      discoveries.push(Date.now())
      if (tier) (bridge as any).catalogStore.captureTier({ _meta: { antigravity: { tier } } })
      return [NEON]
    },
  })
  const status = await bridge.loadCachedModels()
  if (status.stale || bridge.needsTierLookup()) await bridge.refreshModelsInBackground({ force: !status.stale })
  return bridge
}

const cache = (withTier: boolean) => ({
  "opencode-agy-agent:model-catalog:v1": {
    version: 2,
    updatedAt: Date.now(),
    models: [NEON],
    ...(withTier ? { tier: TIER } : {}),
  },
})

/** `count` plugin loads in a row, as a service restart makes. */
async function loads(count: number, storage: Record<string, unknown> | undefined, tier?: typeof TIER) {
  const discoveries: number[] = []
  const bridges: SessionBridgeManager[] = []
  for (let i = 0; i < count; i++) bridges.push(await load(discoveries, storage, tier))
  return { discoveries, bridges, disposeAll: () => Promise.all(bridges.map((b) => b.disposeAll())) }
}

describe("a service restart loads the plugin many times, but asks agy at most once", () => {
  test("ten loads with a fresh cache that knows the tier: no discovery, every load knows the tier", async () => {
    const t = await loads(10, cache(true), TIER)
    expect(t.discoveries).toHaveLength(0)
    expect(t.bridges.map((b) => b.getAccountTier())).toEqual(Array(10).fill(TIER))
    await t.disposeAll()
  })

  test("ten loads with a cache that lacks the tier: one discovery, and the tier reaches every later load", async () => {
    const t = await loads(10, cache(false), TIER)
    expect(t.discoveries).toHaveLength(1)
    expect(t.bridges.slice(1).map((b) => b.getAccountTier())).toEqual(Array(9).fill(TIER))
    await t.disposeAll()
  })

  test("an account that reports no tier is asked once per process, not on every load", async () => {
    const t = await loads(5, cache(false))
    expect(t.discoveries).toHaveLength(1)
    await t.disposeAll()
  })
})
