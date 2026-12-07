import { afterEach, describe, expect, test } from "bun:test"
import { FALLBACK_MODELS } from "../../src/acp/catalog.js"
import type { AcpDiscoveredModel } from "../../src/acp/protocol.js"
import { ModelCatalogStore, resetCatalogStateForTests } from "../../src/bridge/catalog-store.js"

afterEach(() => resetCatalogStateForTests())

const NEON: AcpDiscoveredModel = { id: "gemini-4-neon", name: "Neon", variants: [], defaultAcpModelId: "gemini-4-neon" }
const CARBON: AcpDiscoveredModel = {
  id: "gemini-4-carbon",
  name: "Carbon",
  variants: [],
  defaultAcpModelId: "gemini-4-carbon",
}

function store(options: { discover: () => Promise<readonly AcpDiscoveredModel[]>; blocked?: boolean }) {
  const writes: any[] = []
  const changes: number[] = []
  const catalog = new ModelCatalogStore({
    defaultCwd: "/tmp",
    storage: {
      get: async () => undefined,
      set: async (_key, value) => void writes.push(value),
      remove: async () => {},
    },
    discover: options.discover,
    isBlocked: async () => options.blocked === true,
    onTierChanged: () => {},
    onModelsChanged: () => void changes.push(1),
  })
  return { catalog, writes, changes }
}

describe("the model list stays the account's own", () => {
  test("an account switch while the account is paused leaves the built-in list, and tells OpenCode", async () => {
    const t = store({ discover: async () => [NEON], blocked: true })
    await t.catalog.resetAccount()
    await t.catalog.refreshInBackground({ force: true })
    expect(t.catalog.models()).toBe(FALLBACK_MODELS)
    expect(t.changes.length).toBeGreaterThan(0)
  })

  test("a discovery in which agy reports no model list keeps the real list and is not stored as fresh", async () => {
    let answer: readonly AcpDiscoveredModel[] = [NEON]
    const t = store({ discover: async () => answer })
    await t.catalog.refresh({ force: true })
    answer = FALLBACK_MODELS
    await t.catalog.refresh({ force: true })
    expect(t.catalog.models().map((m) => m.id)).toEqual(["gemini-4-neon"])
    expect(t.writes).toHaveLength(1)
  })

  test("a discovery still running for the previous account writes nothing after the switch", async () => {
    let finish!: (models: readonly AcpDiscoveredModel[]) => void
    const t = store({ discover: () => new Promise((resolve) => (finish = resolve)) })
    const running = t.catalog.refresh({ force: true })
    while (!finish) await new Promise((resolve) => setImmediate(resolve)) // the discovery has started
    await t.catalog.resetAccount()
    finish([CARBON])
    await running
    expect(t.writes).toHaveLength(0)
    expect(t.catalog.models()).toBe(FALLBACK_MODELS)
  })

  test("an unknown model is looked up again once a failed discovery can succeed", async () => {
    let fail = true
    const t = store({
      discover: async () => {
        if (fail) throw new Error("agy missing for a moment")
        return [NEON, CARBON]
      },
    })
    expect(await t.catalog.checkOffered("gemini-4-carbon")).toBeUndefined() // nothing known yet: not refused
    ;(t.catalog as any).catalog = [NEON]
    expect(await t.catalog.checkOffered("gemini-4-carbon")).toContain("does not offer")
    fail = false
    expect(await t.catalog.checkOffered("gemini-4-carbon")).toBeUndefined()
  })
})
