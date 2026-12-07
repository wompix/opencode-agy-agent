import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext, runTurn, waitUntil } from "../helpers/bridge-context.js"
import { agySessionStorageKey, fakeAcpProcess } from "../helpers/fake-acp-process.js"

const SESSION = "start-sess"
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A bridge whose first process parks at `initialize` until `release()`; later processes start at once. */
function parkedStart(ctx = fakeBridgeContext()) {
  const procs: any[] = []
  let release!: () => void
  const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", {
    createProc: () => {
      const index = procs.length
      const gate = index === 0 ? new Promise<void>((resolve) => (release = resolve)) : undefined
      const proc: any = fakeAcpProcess({
        sessionId: `acp-${index}`,
        initialize: () => gate ?? Promise.resolve(),
        newSession: (params) => {
          proc.newSessionServers.push(params.mcpServers)
          return { sessionId: `acp-${index}` }
        },
      })
      proc.newSessionServers = []
      procs.push(proc)
      return proc
    },
  })
  const session = () => (bridge as any).getOrCreateSession(SESSION)
  const ensure = () => (bridge as any).ensureAcpSession(session())
  return { bridge, procs, release: () => release(), session, ensure }
}

describe("an agy process that is still starting", () => {
  test("two starters while it is parked spawn one process, and both get it", async () => {
    const t = parkedStart()
    expect(t.session().startGeneration).toBe(0)
    const starters = [t.ensure(), t.ensure()]
    await pause(20)
    expect(t.procs).toHaveLength(1)
    t.release()
    const [a, b] = await Promise.all(starters)
    expect([a.proc === t.procs[0], b.proc === t.procs[0]]).toEqual([true, true])
    await t.bridge.disposeAll()
  })

  test("a reset invalidates the start: the stale process is disposed, and exactly one retry is installed", async () => {
    const t = parkedStart()
    const starters = [t.ensure(), t.ensure()]
    await pause(20)
    const reset = t.bridge.resetSession(SESSION)
    expect(t.session().startGeneration).toBe(1)
    t.release()
    await reset
    const [a, b] = await Promise.all(starters)

    expect(t.procs.map((p) => p.disposed)).toEqual([true, false])
    expect([a.proc, b.proc, t.session().proc].map((p) => p === t.procs[1])).toEqual([true, true, true])
    expect(a.acpSessionId).toBe("acp-1")
    // No orphans: only the installed process is still tracked.
    const tracked = (t.bridge as any).procs
    expect({ size: tracked.size, installed: tracked.has(t.procs[1]) }).toEqual({ size: 1, installed: true })
    await t.bridge.disposeAll()
  })

  test("the retry after a reset attaches the single oc MCP server", async () => {
    const t = parkedStart()
    const starter = t.ensure()
    await pause(20)
    const reset = t.bridge.resetSession(SESSION)
    t.release()
    await reset
    await starter
    expect(t.procs[1].newSessionServers).toMatchObject([[{ name: "oc" }]])
    await t.bridge.disposeAll()
  })
})

describe("the retry after a reset invalidated a start", () => {
  test("waits for the reset's storage cleanup before it reads the stored session", async () => {
    const key = agySessionStorageKey(SESSION)
    const events: string[] = []
    let finishCleanup!: () => void
    const cleanupGate = new Promise<void>((resolve) => {
      finishCleanup = resolve
    })
    const ctx = fakeBridgeContext({ [key]: "acp-stale" })
    const read = ctx.storage.get
    const remove = ctx.storage.remove
    ctx.storage.get = (k: string) => {
      if (k === key) events.push("read")
      return read(k)
    }
    ctx.storage.remove = (k: string) =>
      k !== key
        ? remove(k)
        : Effect.promise(async () => {
            events.push("cleanup-begun")
            await cleanupGate
            events.push("cleanup-done")
            await Effect.runPromise(remove(k))
          })

    const t = parkedStart(ctx)
    const starter = t.ensure()
    await waitUntil(() => t.procs.length === 1)
    const reset = t.bridge.resetSession(SESSION)
    expect(t.session().startGeneration).toBe(1)
    t.release()
    await pause(50)
    // The stale start disposed itself; the retry is parked on the reset barrier: no second spawn, no storage read yet.
    expect({ procs: t.procs.length, staleDisposed: t.procs[0].disposed, events }).toEqual({
      procs: 1,
      staleDisposed: true,
      events: ["cleanup-begun"],
    })

    finishCleanup()
    const ensured = await starter
    await reset
    expect({
      procs: t.procs.length,
      ensuredOnRetry: ensured.proc === t.procs[1],
      installed: t.session().proc === t.procs[1],
      events,
    }).toEqual({ procs: 2, ensuredOnRetry: true, installed: true, events: ["cleanup-begun", "cleanup-done", "read"] })
    await t.bridge.disposeAll()
  })

  test("is set up again when a reset lands during setModel, instead of prompting the disposed process", async () => {
    const prompted: string[] = []
    let spawned = 0
    const bridge: SessionBridgeManager = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir", {
      createProc: () => {
        const index = spawned++
        return fakeAcpProcess({
          sessionId: `acp-reval-${index}`,
          setModel: () => (index === 0 ? bridge.resetSession("ses-reval-1") : undefined),
          prompt: () => {
            prompted.push(`prompt-${index}`)
            return { stopReason: "end_turn" }
          },
        })
      },
    })
    const parts = await runTurn(bridge, "gemini-4-neon", "ses-reval-1", "hello")
    // The disposed first process was never prompted; the second served the turn.
    expect({ end: parts.at(-1)?.finishReason?.unified, spawned, prompted }).toEqual({
      end: "stop",
      spawned: 2,
      prompted: ["prompt-1"],
    })
    await bridge.disposeAll()
  })

  test("is set up again when a reset lands while the mode is applied (the last setup step)", async () => {
    const prompted: string[] = []
    let spawned = 0
    const bridge: SessionBridgeManager = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir", {
      createProc: () => {
        const index = spawned++
        return fakeAcpProcess({
          sessionId: `acp-mode-${index}`,
          setConfigOption: (_sid, id) =>
            index === 0 && id === "mode" ? bridge.resetSession("ses-mode-1").then(() => ({})) : {},
          prompt: () => {
            prompted.push(`prompt-${index}`)
            return { stopReason: "end_turn" }
          },
        })
      },
    })
    bridge.updateContextSnapshot("ses-mode-1", { systemText: "", agent: "plan", tools: {} })
    const parts = await runTurn(bridge, "gemini-4-neon", "ses-mode-1", "hello")
    expect({ end: parts.at(-1)?.finishReason?.unified, spawned, prompted }).toEqual({
      end: "stop",
      spawned: 2,
      prompted: ["prompt-1"],
    })
    await bridge.disposeAll()
  })
})
