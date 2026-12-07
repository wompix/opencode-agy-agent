import { afterEach, describe, expect, test } from "bun:test"
import type { AcpDiscoveredModel } from "../../src/acp/protocol.js"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext, partsOutcome, runTurn, waitUntil } from "../helpers/bridge-context.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

afterEach(() => resetSharedCatalogForTests())

const model = (id: string): AcpDiscoveredModel => ({ id, name: id, variants: [], defaultAcpModelId: id })
const HOUR = 60 * 60 * 1000

/** A bridge whose catalogue was cached at `cachedAt` (or never), and whose discovery returns `discovered`. */
function rig(opts: { cachedAt?: number; cached?: readonly string[]; discovered?: readonly string[] } = {}) {
  const storage =
    opts.cachedAt === undefined
      ? undefined
      : {
          "opencode-agy-agent:model-catalog:v1": {
            version: 2,
            updatedAt: opts.cachedAt,
            models: (opts.cached ?? ["gemini-4-neon"]).map(model),
          },
        }
  const discoveries: number[] = []
  const procs: any[] = []
  const bridge = new SessionBridgeManager(fakeBridgeContext(storage), "/tmp/acp-test-dir", {
    createProc: () => {
      const proc = fakeAcpProcess()
      procs.push(proc)
      return proc
    },
    discoverModels: async () => {
      discoveries.push(Date.now())
      return (opts.discovered ?? ["gemini-4-neon"]).map(model)
    },
  })
  const turn = (modelID: string, sid = "m-1") => runTurn(bridge, modelID, sid, "hi")
  const text = (parts: any[]) =>
    partsOutcome(parts)
      .filter(([kind]) => kind === "text")
      .map(([, delta]) => delta)
      .join("")
  return { bridge, discoveries, procs, turn, text }
}

describe("a model the catalogue does not know", () => {
  test("gets exactly one refresh, then a clear error without asking agy", async () => {
    const t = rig({ cachedAt: Date.now(), cached: ["gemini-4-neon"] })
    await t.bridge.loadCachedModels()

    const first = await t.turn("gemini-9-ghost")
    const second = await t.turn("gemini-9-ghost", "m-2")

    expect(t.discoveries).toHaveLength(1)
    expect(t.text(first)).toContain('does not offer the model "gemini-9-ghost"')
    expect(t.text(second)).toContain('does not offer the model "gemini-9-ghost"')
    expect(t.procs).toHaveLength(0)
    await t.bridge.disposeAll()
  })

  test("is used right away when the refreshed catalogue has it", async () => {
    const t = rig({ cachedAt: Date.now(), cached: ["gemini-4-neon"], discovered: ["gemini-4-neon", "gemini-5-new"] })
    await t.bridge.loadCachedModels()
    const parts = await t.turn("gemini-5-new")
    expect(t.discoveries).toHaveLength(1)
    expect(partsOutcome(parts).at(-1)).toEqual(["finish", "stop"])
    expect(t.procs).toHaveLength(1)
    await t.bridge.disposeAll()
  })
})

describe("when turns refresh the catalogue", () => {
  test("a fresh catalogue causes no discovery during turns", async () => {
    const t = rig({ cachedAt: Date.now() })
    await t.bridge.loadCachedModels()
    await t.turn("gemini-4-neon")
    await t.turn("gemini-4-neon")
    expect(t.discoveries).toHaveLength(0)
    await t.bridge.disposeAll()
  })

  test("past the TTL a turn refreshes in the background, at most once per retry window", async () => {
    const t = rig({ cachedAt: Date.now() - 7 * HOUR, discovered: [] })
    await t.bridge.loadCachedModels()
    await t.turn("gemini-4-neon")
    await waitUntil(() => t.discoveries.length === 1)
    // Discovery returned nothing, so the catalogue stays old; the next turns must not relaunch it.
    await t.turn("gemini-4-neon")
    await t.turn("gemini-4-neon")
    expect(t.discoveries).toHaveLength(1)
    await t.bridge.disposeAll()
  })

  test("nothing refreshes before the plugin has served an Antigravity request", () => {
    const t = rig()
    expect(t.bridge.hasBeenUsed()).toBe(false)
    expect(t.discoveries).toHaveLength(0)
  })
})
