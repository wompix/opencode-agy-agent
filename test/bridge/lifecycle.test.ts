import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../../src/bridge/registry.js"
import { SESSION_END_EVENTS } from "../../src/bridge/session.js"
import {
  BRIDGE_TEST_CWD,
  fakeBridgeContext,
  partsOutcome,
  providerErrorOf,
  readStreamParts,
  runTurn,
  waitUntil,
} from "../helpers/bridge-context.js"
import { userText } from "../helpers/conversation.js"
import { agySessionStorageKey, fakeAcpProcess } from "../helpers/fake-acp-process.js"

const open: SessionBridgeManager[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map((bridge) => bridge.disposeAll()))
  resetSharedCatalogForTests()
})

/** A bridge whose agy children are recorded; `onPrompt` replaces the prompt behaviour of each. */
function rig(onPrompt?: (prompt: any[]) => Promise<any>) {
  const procs: any[] = []
  const resumes: string[] = []
  const ctx = fakeBridgeContext()
  const bridge = new SessionBridgeManager(ctx, BRIDGE_TEST_CWD, {
    createProc: () => {
      const proc = fakeAcpProcess({ prompt: onPrompt ? ({ prompt }) => onPrompt(prompt) : "end_turn" })
      const resume = proc.resumeSession
      proc.resumeSession = async (params: any) => {
        resumes.push(params.sessionId)
        return resume(params)
      }
      procs.push(proc)
      return proc
    },
  })
  open.push(bridge)
  const turn = (sid: string, text = "hello") => runTurn(bridge, "gemini-4-neon", sid, text)
  const stored = (sid: string) => Effect.runPromise(ctx.storage.get(agySessionStorageKey(sid)))
  return { bridge, procs, resumes, turn, stored }
}

/** A turn started but not read, for the tests that act while it runs. */
const startTurn = (bridge: SessionBridgeManager, sid: string) =>
  bridge.createLanguageModel("gemini-4-neon").doStream({
    prompt: [userText("hello")],
    headers: { "x-opencode-session-id": sid },
  } as any)

describe("which events end a session", () => {
  test("exactly three events end a turn or a session; compaction is not one of them", () => {
    expect(SESSION_END_EVENTS).toEqual({
      "session.deleted": "deleted",
      "session.execution.interrupted": "interrupted",
      "session.execution.failed": "failed",
    })
  })

  test("compaction is not a session-ending event: the next turn resumes agy's full context", async () => {
    const t = rig()
    await t.turn("cmp-1")
    const before = await t.stored("cmp-1")
    expect(Object.keys(SESSION_END_EVENTS)).not.toContain("session.compaction.ended")
    await t.turn("cmp-1", "after compaction")
    expect(await t.stored("cmp-1")).toBe(before)
    expect(t.procs).toHaveLength(1)
    expect(t.procs[0]._state.prompts).toHaveLength(2)
  })
})

describe("a deleted session", () => {
  test("disposes the agy process and forgets the persisted id", async () => {
    const t = rig()
    await t.turn("life-1")
    expect(await t.stored("life-1")).toBeTruthy()

    await t.bridge.disposeSession("life-1", "deleted")

    expect(t.procs[0]._state.disposed).toBe(true)
    expect(t.bridge.liveProcessCount()).toBe(0)
    expect(await t.stored("life-1")).toBeUndefined()
  })

  test("is cleaned up even when agy's session/close fails", async () => {
    const t = rig()
    await t.turn("del-1")
    t.procs[0].closeSession = async () => {
      throw new Error("agy already gone")
    }
    await t.bridge.disposeSession("del-1", "deleted")
    expect(t.procs[0]._state.disposed).toBe(true)
    expect(t.bridge.liveProcessCount()).toBe(0)
    expect(await t.stored("del-1")).toBeUndefined()
  })

  test("that the manager never saw is ignored", async () => {
    const t = rig()
    await t.bridge.disposeSession("never-seen", "failed")
    expect(t.bridge.liveProcessCount()).toBe(0)
  })
})

describe("an interrupted or failed turn", () => {
  test.each(["interrupted", "failed"] as const)(
    "%s: the process and agy's own session id are kept, so the next turn resumes with full context",
    async (reason) => {
      const t = rig()
      await t.turn("life-4")
      const before = await t.stored("life-4")
      expect(before).toBeTruthy()

      await t.bridge.disposeSession("life-4", reason)

      expect(t.procs[0]._state.disposed).toBe(false)
      expect(t.bridge.liveProcessCount()).toBe(1)
      expect(await t.stored("life-4")).toBe(before)
      await t.turn("life-4", "continue")
      expect(t.procs).toHaveLength(1)
    },
  )

  test("an interrupt ends the running turn with a readable reason and keeps the process", async () => {
    let release!: () => void
    const t = rig(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ stopReason: "cancelled" })
        }),
    )
    const reading = startTurn(t.bridge, "life-3").then((r) => readStreamParts(r.stream as any))
    await waitUntil(() => t.procs.length === 1 && t.procs[0]._state.prompts.length === 1)

    await t.bridge.disposeSession("life-3", "interrupted")
    release?.()
    const parts = await reading

    expect(providerErrorOf(parts)?.message).toBe("Interrupted by user")
    expect(t.procs[0]._state.disposed).toBe(false)
    expect(t.bridge.liveProcessCount()).toBe(1)
  })
})

describe("which conversations agy holds (used to answer compaction locally)", () => {
  test("a conversation with an agy session counts, an unknown one does not", async () => {
    const t = rig()
    await t.turn("held-1")
    expect(await t.bridge.hasAgySession("held-1")).toBe(true)
    expect(await t.bridge.hasAgySession("never-used")).toBe(false)
  })
})

describe("plugin cleanup leaves nothing running", () => {
  const relayUrl = (bridge: SessionBridgeManager, sid: string): string => (bridge as any).mcpRelay.urlForSession(sid)

  async function isClosed(url: string): Promise<boolean> {
    try {
      await fetch(url, { method: "POST", body: "{}" })
      return false
    } catch {
      return true
    }
  }

  test("disposeAll closes every agy child and the relay socket", async () => {
    const t = rig()
    await t.turn("clean-1")
    await t.turn("clean-2")
    const url = relayUrl(t.bridge, "clean-1")
    expect(await isClosed(url)).toBe(false)

    await t.bridge.disposeAll()

    expect(t.procs.every((p) => p._state.disposed)).toBe(true)
    expect(t.bridge.liveProcessCount()).toBe(0)
    expect(await isClosed(url)).toBe(true)
  })

  test("cleanup then setup, twice in one process (a manual reload), leaks no child and no socket", async () => {
    const rounds: Array<{ t: ReturnType<typeof rig>; url: string }> = []
    for (const round of [0, 1]) {
      const t = rig()
      await t.turn(`reload-${round}`)
      rounds.push({ t, url: relayUrl(t.bridge, `reload-${round}`) })
      await t.bridge.disposeAll()
    }
    expect(rounds.flatMap(({ t }) => t.procs)).toHaveLength(2)
    expect(rounds.flatMap(({ t }) => t.procs).every((p) => p._state.disposed)).toBe(true)
    for (const { t, url } of rounds) {
      expect(t.bridge.liveProcessCount()).toBe(0)
      expect(await isClosed(url)).toBe(true)
    }
  })

  test("cleanup while an agy process is still starting disposes it too", async () => {
    let releaseInit!: () => void
    const gate = new Promise<void>((r) => {
      releaseInit = r
    })
    const procs: any[] = []
    const bridge = new SessionBridgeManager(fakeBridgeContext(), BRIDGE_TEST_CWD, {
      createProc: () => {
        const proc = fakeAcpProcess()
        proc.initialize = async () => {
          await gate
          return {}
        }
        procs.push(proc)
        return proc
      },
    })
    open.push(bridge)
    const starting = Promise.resolve(startTurn(bridge, "race-1")).catch(() => undefined)
    await waitUntil(() => procs.length === 1)
    const url = relayUrl(bridge, "race-1")

    const cleanup = bridge.disposeAll()
    releaseInit()
    await cleanup
    await starting

    expect(procs[0]._state.disposed).toBe(true)
    expect(bridge.liveProcessCount()).toBe(0)
    expect(await isClosed(url)).toBe(true)
  })
})

describe("live process limit", () => {
  test("at the limit, the least recently used idle process is released and later resumes", async () => {
    const t = rig()
    for (const sid of ["cap-1", "cap-2", "cap-3", "cap-4"]) await t.turn(sid)
    expect(t.bridge.liveProcessCount()).toBe(4)
    const oldestId = await t.stored("cap-1")

    await t.turn("cap-5")

    expect(t.procs).toHaveLength(5)
    expect(t.procs[0]._state.disposed).toBe(true)
    expect(t.procs.slice(1).every((p) => !p._state.disposed)).toBe(true)
    expect(t.bridge.liveProcessCount()).toBe(4)
    // The released conversation keeps its agy session id ...
    expect(await t.stored("cap-1")).toBe(oldestId)

    // ... and resumes it on its next turn (making room again by releasing the next oldest).
    await t.turn("cap-1", "back")
    expect(t.resumes).toEqual([oldestId as string])
    expect(t.procs[1]._state.disposed).toBe(true)
    expect(t.bridge.liveProcessCount()).toBe(4)
  })

  test("when every process is mid-turn, a new session is refused without spawning anything", async () => {
    const t = rig(() => new Promise(() => {}))
    for (const sid of ["busy-1", "busy-2", "busy-3", "busy-4"]) await startTurn(t.bridge, sid)
    await waitUntil(() => t.procs.filter((p) => p._state.prompts.length === 1).length === 4)

    const fifth = await Promise.resolve(startTurn(t.bridge, "busy-5")).then(
      async (r) => providerErrorOf(await readStreamParts(r.stream as any))?.message ?? "",
      (err) => String(err?.message ?? err),
    )

    expect(fifth).toMatch(/already running 4 sessions with turns in progress.*Wait for one/)
    expect(t.procs).toHaveLength(4)
    expect(t.procs.every((p) => !p._state.disposed)).toBe(true)
  })
})

describe("agy keeps its own context (no avoidable new sessions)", () => {
  const tools = (names: readonly string[]) =>
    Object.fromEntries(names.map((n) => [n, { description: `${n} tool`, input: { type: "object" } }]))
  const BUILD_TOOLS = ["read", "edit", "bash", "mytool"]

  /** A conversation whose first turn ran as `build`; later `new` sessions are counted. */
  async function afterBuildTurn() {
    const t = rig()
    const newSessions: string[] = []
    const snapshot = (agent: string, names: readonly string[]) =>
      t.bridge.updateContextSnapshot("ctx-1", { systemText: "", agent, tools: tools(names) })
    snapshot("build", BUILD_TOOLS)
    await t.turn("ctx-1")
    const original = t.procs[0].newSession
    t.procs[0].newSession = async (params: any) => {
      newSessions.push("new")
      return original(params)
    }
    return { ...t, newSessions, snapshot }
  }

  test("switching between build and plan, which only changes agy-native tools, keeps the agy session", async () => {
    const t = await afterBuildTurn()
    const before = await t.stored("ctx-1")
    t.snapshot("plan", ["read", "mytool"])
    await t.turn("ctx-1", "plan this")
    t.snapshot("build", BUILD_TOOLS)
    await t.turn("ctx-1", "build it")
    expect(t.newSessions).toEqual([])
    expect(await t.stored("ctx-1")).toBe(before)
    expect(t.procs).toHaveLength(1)
  })

  test("a change in the tools the relay serves still refreshes the agy session (agy caches the list)", async () => {
    const t = await afterBuildTurn()
    t.snapshot("build", [...BUILD_TOOLS, "othertool"])
    await t.turn("ctx-1", "use the new tool")
    expect(t.newSessions).toEqual(["new"])
    expect(t.procs).toHaveLength(1)
  })
})

describe("forks keep agy's context when they can", () => {
  /** Applies `patch` to every agy child the bridge starts from now on. */
  function patchNewProcs(bridge: SessionBridgeManager, patch: (proc: any) => void) {
    const realCreate = (bridge as any).createProcFn
    ;(bridge as any).createProcFn = (opts: any) => {
      const proc = realCreate(opts)
      patch(proc)
      return proc
    }
  }

  /** A parent that has had a turn and a child registered as its fork. */
  async function forkedChild(t: ReturnType<typeof rig>, parent: string, child: string, throughLatestMessage = true) {
    await t.turn(parent)
    return t.bridge.noteFork({ sessionID: child, parentID: parent, throughLatestMessage })
  }

  test("a fork through the latest message forks agy's session on the child's first turn", async () => {
    const t = rig()
    expect(await forkedChild(t, "parent-1", "child-1")).toBe(true)
    const parentAgyId = (await t.stored("parent-1")) as string
    await t.turn("child-1", "continue in the fork")

    const childProc = t.procs[1]
    expect(childProc._state.forks).toEqual([parentAgyId])
    expect(childProc._state.newSessions).toBe(0)
    expect(await t.stored("child-1")).toBe(`fork-of-${parentAgyId}`)
  })

  test("a forked session already holds the history: only the new message is sent, no text handoff", async () => {
    const t = rig()
    await forkedChild(t, "parent-1", "child-1")
    await t.turn("child-1", "continue in the fork")
    expect(JSON.stringify(t.procs[1]._state.prompts[0])).not.toContain("Earlier conversation, as plain text")
  })

  test("a fork from an earlier message is not mirrored (agy's copy would include later messages)", async () => {
    const t = rig()
    expect(await forkedChild(t, "parent-2", "child-2", false)).toBe(false)
    await t.turn("child-2")
    expect(t.procs[1]._state.forks).toEqual([])
    expect(t.procs[1]._state.newSessions).toBe(1)
  })

  test("if the parent has another turn before the child starts, the child starts fresh instead", async () => {
    const t = rig()
    await forkedChild(t, "parent-3", "child-3")
    await new Promise((r) => setTimeout(r, 2))
    await t.turn("parent-3", "parent moves on")
    await t.turn("child-3")
    const childProc = t.procs.at(-1)
    expect(childProc._state.forks).toEqual([])
    expect(childProc._state.newSessions).toBe(1)
  })

  test("a parent with no agy session falls back to a fresh session", async () => {
    const t = rig()
    expect(await t.bridge.noteFork({ sessionID: "child-4", parentID: "unknown", throughLatestMessage: true })).toBe(
      false,
    )
  })

  test("an agy without fork support falls back to a fresh session", async () => {
    const t = rig()
    await forkedChild(t, "parent-5", "child-5")
    patchNewProcs(t.bridge, (proc) => {
      proc.canForkSessions = false
    })
    await t.turn("child-5")
    expect(t.procs.at(-1)._state.forks).toEqual([])
    expect(t.procs.at(-1)._state.newSessions).toBe(1)
  })

  test("a failed agy fork falls back to a fresh session instead of failing the turn", async () => {
    const t = rig()
    await forkedChild(t, "parent-6", "child-6")
    patchNewProcs(t.bridge, (proc) => {
      proc.forkSession = async () => {
        throw new Error("fork refused")
      }
    })
    const parts = await t.turn("child-6")
    expect(partsOutcome(parts).at(-1)).toEqual(["finish", "stop"])
    expect(t.procs.at(-1)._state.newSessions).toBe(1)
  })
})
