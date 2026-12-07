import { afterEach, describe, expect, test } from "bun:test"
import type { AcpDiscoveredModel } from "../../src/acp/protocol.js"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext } from "../helpers/bridge-context.js"

const carbon: AcpDiscoveredModel = {
  id: "gemini-4-carbon",
  name: "Gemini 4 Carbon",
  family: "gemini-4-carbon",
  defaultAcpModelId: "gemini-4-carbon-high",
  variants: [{ id: "high", acpModelId: "gemini-4-carbon-high", thoughtLevel: "high" }],
}
const modelIds = (bridge: SessionBridgeManager) => bridge.getModels().map((m) => m.id)

describe("model discovery shared by the workspaces of one OpenCode server", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  /** Two workspaces on one storage, both refreshing at once while live discovery takes a moment. */
  async function afterBothRefresh() {
    const ctx = fakeBridgeContext()
    let discoverCalls = 0
    let reloadNotifications = 0
    const options = {
      onCatalogChanged: () => reloadNotifications++,
      discoverModels: async () => {
        discoverCalls++
        await new Promise((r) => setTimeout(r, 15))
        return [carbon]
      },
    }
    const [first, second] = [
      new SessionBridgeManager(ctx, "/tmp/w1", options),
      new SessionBridgeManager(ctx, "/tmp/w2", options),
    ]
    const cold = [await first.loadCachedModels(), await second.loadCachedModels()]
    const changed = await Promise.all([first.refreshModelsInBackground(), second.refreshModelsInBackground()])
    return { ctx, first, second, cold, changed, discoverCalls, reloadNotifications: () => reloadNotifications }
  }

  test("a cold cache is stale for every workspace", async () => {
    const t = await afterBothRefresh()
    expect(t.cold.map((c) => c.stale)).toEqual([true, true])
    await Promise.all([t.first.disposeAll(), t.second.disposeAll()])
  })

  test("simultaneous refreshes share one live discovery, and each workspace is told the catalog changed", async () => {
    const t = await afterBothRefresh()
    expect({
      discoverCalls: t.discoverCalls,
      changed: t.changed,
      notifications: t.reloadNotifications(),
      models: modelIds(t.first),
    }).toEqual({ discoverCalls: 1, changed: [true, true], notifications: 2, models: ["gemini-4-carbon"] })
    await Promise.all([t.first.disposeAll(), t.second.disposeAll()])
  })

  test("a restarted server loads the fresh catalog from storage without discovering again", async () => {
    const t = await afterBothRefresh()
    // A fresh server start: the memory cache is gone, storage persists.
    resetSharedCatalogForTests()
    let discoverCalls = 0
    const restarted = new SessionBridgeManager(t.ctx, "/tmp/w1", {
      discoverModels: async () => {
        discoverCalls++
        return [carbon]
      },
    })
    const loaded = await restarted.loadCachedModels()
    expect({ stale: loaded.stale, changed: loaded.changed, models: modelIds(restarted), discoverCalls }).toEqual({
      stale: false,
      changed: true,
      models: ["gemini-4-carbon"],
      discoverCalls: 0,
    })
    await Promise.all([t.first.disposeAll(), t.second.disposeAll(), restarted.disposeAll()])
  })
})
