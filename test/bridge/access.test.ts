import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { type AccessBlock, AccessGate } from "../../src/bridge/access.js"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { BRIDGE_TEST_CWD, fakeBridgeContext, runTurn } from "../helpers/bridge-context.js"

const DENIED = "PERMISSION_DENIED (code 403)"
const BLOCK_KEY = "opencode-agy-agent:blocked"

/** A gate over in-memory storage, counting how it is used. */
function memoryStorage(initial?: unknown) {
  let value = initial
  const calls = { read: 0, write: 0, remove: 0 }
  return {
    calls,
    value: () => value,
    storage: {
      read: async () => {
        calls.read++
        return value
      },
      write: (block: AccessBlock) => {
        calls.write++
        value = { ...block }
      },
      remove: async () => {
        calls.remove++
        value = undefined
      },
    },
  }
}

describe("the access block, as the gate keeps it", () => {
  test("tripping persists the block, and it carries no expiry", () => {
    const mem = memoryStorage()
    let changes = 0
    const gate = new AccessGate(mem.storage, () => changes++)
    const block = gate.trip(`  ${DENIED}  `)
    expect(block.reason).toBe(DENIED)
    expect(Object.keys(block).sort()).toEqual(["reason", "since"])
    expect(mem.value()).toEqual(block)
    expect(changes).toBe(1)
  })

  test("only clear removes it", async () => {
    const mem = memoryStorage()
    const gate = new AccessGate(mem.storage)
    gate.trip("PERMISSION_DENIED")
    await gate.load()
    expect(gate.current()).toBeDefined()
    await gate.clear("user-retry")
    expect(gate.current()).toBeUndefined()
    expect(mem.value()).toBeUndefined()
  })
})

describe("restoring the access block", () => {
  test("a persisted block is restored once, however many callers ask", async () => {
    const mem = memoryStorage({ reason: "PERMISSION_DENIED", since: 5 })
    const gate = new AccessGate(mem.storage)
    await Promise.all([gate.load(), gate.load(), gate.load()])
    expect(mem.calls.read).toBe(1)
    expect(gate.current()).toEqual({ reason: "PERMISSION_DENIED", since: 5 })
  })

  test("a block survives plugin cleanup and setup (it is persisted, not timed)", async () => {
    const ctx = fakeBridgeContext()
    const first = new SessionBridgeManager(ctx, BRIDGE_TEST_CWD)
    ;(first as any).tripAccessBlock(DENIED)
    await new Promise((r) => setTimeout(r, 10))
    await first.disposeAll()

    const second = new SessionBridgeManager(ctx, BRIDGE_TEST_CWD)
    await (second as any).loadPersistedBlock()
    expect(second.getAccessBlock()?.reason).toBe(DENIED)
    await second.disposeAll()
  })

  test("concurrent turns share one in-flight read of the stored block and spawn nothing", async () => {
    const reads: string[] = []
    let releaseReads!: () => void
    const readGate = new Promise<void>((r) => {
      releaseReads = r
    })
    const ctx = fakeBridgeContext({ [BLOCK_KEY]: { reason: DENIED, since: Date.now() } })
    const rawGet = ctx.storage.get.bind(ctx.storage)
    ctx.storage.get = (key: string) => {
      reads.push(String(key))
      return Effect.promise(async () => {
        await readGate
        return await Effect.runPromise(rawGet(key))
      })
    }
    let spawns = 0
    const bridge = new SessionBridgeManager(ctx, BRIDGE_TEST_CWD, {
      createProc: (() => {
        spawns++
        throw new Error("must not spawn while access is blocked")
      }) as any,
    })

    const turns = Promise.all([
      runTurn(bridge, "gemini-4-neon", "ses-shared-a", "hi"),
      runTurn(bridge, "gemini-4-neon", "ses-shared-b", "hi"),
    ])
    await new Promise((r) => setTimeout(r, 50))
    expect(spawns).toBe(0) // both wait on the same load: nothing is spawned while hydrating
    releaseReads()
    await turns
    expect(bridge.getAccessBlock()).toBeDefined()
    expect(reads.filter((key) => key === BLOCK_KEY)).toHaveLength(1)
    expect(spawns).toBe(0)
    await bridge.disposeAll()
  })

  test("an unreadable store means no block, not a crash", async () => {
    const gate = new AccessGate({
      read: async () => {
        throw new Error("storage down")
      },
      write: () => {},
      remove: async () => {},
    })
    await gate.load()
    expect(gate.current()).toBeUndefined()
  })
})

describe("a stored block that cannot be read is not taken for no block", () => {
  test("the gate says the state is unknown, and reads again next time", async () => {
    let fail = true
    const gate = new AccessGate({
      read: async () => {
        if (fail) throw new Error("storage unavailable")
        return { reason: DENIED, since: 1 }
      },
      write: () => {},
      remove: async () => {},
    })
    await gate.load()
    expect(gate.current()).toBeUndefined()
    expect(gate.unknown()).toBe(true)
    fail = false
    await gate.load()
    expect(gate.unknown()).toBe(false)
    expect(gate.current()?.reason).toBe(DENIED)
  })

  test("a turn meanwhile sends nothing to agy and says why", async () => {
    const ctx = fakeBridgeContext()
    const realGet = ctx.storage.get
    ctx.storage.get = (key: string) =>
      key === BLOCK_KEY ? Effect.fail(new Error("storage unavailable")) : realGet(key)
    let spawned = 0
    const bridge = new SessionBridgeManager(ctx, BRIDGE_TEST_CWD, {
      createProc: () => {
        spawned++
        throw new Error("must not start agy")
      },
      discoverModels: async () => {
        spawned++
        return []
      },
    })
    bridge.updateContextSnapshot("s", { systemText: "", agent: "build", tools: {} })
    const parts = await runTurn(bridge, "gemini-4-neon", "s", "hello")
    const text = parts
      .filter((p: any) => p.type === "text-delta")
      .map((p: any) => p.delta)
      .join("")
    expect(text).toContain("could not be read")
    expect(spawned).toBe(0)
    await bridge.disposeAll()
  })
})
