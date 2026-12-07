import { describe, expect, test } from "bun:test"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext, runTurn } from "../helpers/bridge-context.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

const IDLE_MS = 40
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** Long enough for a release due after IDLE_MS to have happened. */
const pastIdle = () => sleep(IDLE_MS * 3)

/** A bridge that releases an idle agy process after IDLE_MS, and the processes it has spawned so far. */
function idleBridge() {
  const procs: any[] = []
  const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir", {
    idleReleaseMs: IDLE_MS,
    createProc: () => {
      const proc = fakeAcpProcess()
      procs.push(proc)
      return proc
    },
  })
  const turn = (sessionID: string, text = "hi") => runTurn(bridge, "gemini-4-hydrogen", sessionID, text)
  const sessionOf = (sessionID: string): any => (bridge as any).getOrCreateSession(sessionID)
  return { bridge, procs, turn, sessionOf }
}

describe("releasing the agy process of an idle conversation", () => {
  /** A finished turn with a tool snapshot, then OpenCode reporting the session idle and the release happening. */
  async function afterRelease() {
    const t = idleBridge()
    await t.turn("ses-idle-1")
    const session = t.sessionOf("ses-idle-1")
    const acpId = session.acpSessionId
    t.bridge.updateContextSnapshot("ses-idle-1", {
      systemText: "",
      agent: "build",
      tools: { mytool: { description: "d", input: { type: "object" } } },
    })
    t.bridge.noteExecutionEnded("ses-idle-1")
    const heldUntilDue = session.proc !== undefined
    await pastIdle()
    return { ...t, session, acpId, heldUntilDue }
  }

  test("happens once OpenCode reports the session idle, keeping the session id and the tool snapshot", async () => {
    const { bridge, procs, session, acpId, heldUntilDue } = await afterRelease()
    expect(acpId).toBeTruthy()
    // The snapshot stays: a request may already have passed the `context` hook.
    expect({
      heldUntilDue,
      released: session.proc === undefined && procs[0].isClosed,
      sessionId: session.acpSessionId,
      snapshotKept: session.contextSnapshot !== undefined,
    }).toEqual({ heldUntilDue: true, released: true, sessionId: acpId, snapshotKept: true })
    await bridge.disposeAll()
  })

  test("is undone by the next turn, which resumes the same agy session with its tools", async () => {
    const { bridge, procs, turn, session, acpId } = await afterRelease()
    await turn("ses-idle-1", "again")
    expect({
      procs: procs.length,
      sessionId: session.acpSessionId,
      signatureStale: session.acpToolsSignature === "code:__missing__",
      tools: session.contextSnapshot.mcpDescriptors.map((d: any) => d.name),
    }).toEqual({ procs: 2, sessionId: acpId, signatureStale: false, tools: ["mytool"] })
    await bridge.disposeAll()
  })

  test("still happens after a turn when OpenCode sends no execution events", async () => {
    const { bridge, procs, turn } = idleBridge()
    await turn("ses-no-events")
    await pastIdle()
    expect(procs[0].isClosed).toBe(true)
    await bridge.disposeAll()
  })

  test("never happens while OpenCode reports an execution running, however long it takes", async () => {
    const { bridge, procs, turn } = idleBridge()
    await turn("ses-busy")
    bridge.noteExecutionStarted("ses-busy")
    await pastIdle()
    const heldWhileRunning = !procs[0].isClosed
    bridge.noteExecutionEnded("ses-busy")
    await pastIdle()
    expect({ heldWhileRunning, releasedAfter: procs[0].isClosed }).toEqual({
      heldWhileRunning: true,
      releasedAfter: true,
    })
    await bridge.disposeAll()
  })

  test("is cancelled when an execution starts, so none lands between the context hook and the turn", async () => {
    const { bridge, procs, turn, sessionOf } = idleBridge()
    await turn("ses-race")
    sessionOf("ses-race").lastActivityAt = Date.now() - 60 * 60 * 1000
    bridge.noteExecutionEnded("ses-race")
    // OpenCode publishes `started` before it builds the request; the timer is cancelled there.
    bridge.noteExecutionStarted("ses-race")
    await pastIdle()
    expect({ closed: procs[0].isClosed, timer: sessionOf("ses-race").idleTimer }).toEqual({
      closed: false,
      timer: undefined,
    })
    await bridge.disposeAll()
  })

  test("waits for a turn in flight and for a pending start, then goes", async () => {
    const { bridge, procs, turn, sessionOf } = idleBridge()
    await turn("ses-held")
    const session = sessionOf("ses-held")
    session.activeTurn = { awaitingOpenCode: new Map(), state: { phase: "running" } }
    bridge.noteExecutionEnded("ses-held")
    await pastIdle()
    const heldByTurn = !procs[0].isClosed

    session.activeTurn = undefined
    session.startLock = Promise.resolve()
    await pastIdle()
    const heldByStart = !procs[0].isClosed

    session.startLock = undefined
    await pastIdle()
    expect({ heldByTurn, heldByStart, released: procs[0].isClosed }).toEqual({
      heldByTurn: true,
      heldByStart: true,
      released: true,
    })
    await bridge.disposeAll()
  })

  test("ignores events for a conversation agy never served", () => {
    const { bridge } = idleBridge()
    bridge.noteExecutionStarted("ses-other-provider")
    bridge.noteExecutionEnded("ses-other-provider")
    expect(bridge.hasSession("ses-other-provider")).toBe(false)
  })

  test("is cancelled when the plugin cleans up", async () => {
    const { bridge, turn, sessionOf } = idleBridge()
    await turn("ses-cleanup")
    const session = sessionOf("ses-cleanup")
    bridge.noteExecutionEnded("ses-cleanup")
    const pending = session.idleTimer !== undefined
    await bridge.disposeAll()
    expect({ pending, afterCleanup: session.idleTimer }).toEqual({ pending: true, afterCleanup: undefined })
  })
})
