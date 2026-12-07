import { afterEach, describe, expect, test } from "bun:test"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../../src/bridge/registry.js"
import { BRIDGE_TEST_CWD, fakeBridgeContext, runTurn } from "../helpers/bridge-context.js"
import { agyTurn, userText } from "../helpers/conversation.js"
import { agySessionStorageKey, fakeAcpProcess } from "../helpers/fake-acp-process.js"

const open: SessionBridgeManager[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map((bridge) => bridge.disposeAll()))
  resetSharedCatalogForTests()
})

function bridgeHolding(sessionID: string | undefined, createProc?: () => any) {
  const storage = sessionID ? { [agySessionStorageKey(sessionID)]: "acp-old" } : {}
  const bridge = new SessionBridgeManager(fakeBridgeContext(storage), BRIDGE_TEST_CWD, { createProc })
  open.push(bridge)
  return bridge
}

describe("when the conversation changes under agy (revert, move)", () => {
  /** A bridge with `sessionID` loaded: agy's session `acp-old` is live in a running process. */
  function withLiveSession(sessionID: string) {
    const proc = fakeAcpProcess()
    const bridge = bridgeHolding(sessionID, () => proc)
    const session = (bridge as any).getOrCreateSession(sessionID)
    session.proc = proc
    session.acpSessionId = "acp-old"
    ;(bridge as any).procs.track(proc)
    return { bridge, session, proc }
  }

  test("a revert sets agy's session aside, keeps the process, and forgets the stored id", async () => {
    const { bridge, session, proc } = withLiveSession("reverted-1")
    await bridge.realignSession("reverted-1", "reverted")
    expect(session.acpSessionId).toBeUndefined()
    expect(session.proc).toBe(proc)
    expect(await (bridge as any).runStorageGet("reverted-1")).toBeUndefined()
  })

  test("a move also replaces the process, which runs in the old directory", async () => {
    const { bridge, session, proc } = withLiveSession("moved-1")
    await bridge.realignSession("moved-1", "moved")
    expect(session.proc).toBeUndefined()
    expect(proc._state.disposed).toBe(true)
    expect(await (bridge as any).runStorageGet("moved-1")).toBeUndefined()
  })

  test("a conversation not loaded right now loses its stored id, so it is never resumed outdated", async () => {
    const bridge = bridgeHolding("cold-1")
    await bridge.realignSession("cold-1", "reverted")
    expect(await (bridge as any).runStorageGet("cold-1")).toBeUndefined()
  })

  test("the next message after a revert hands the remaining history to a fresh agy session", async () => {
    const procs: any[] = []
    const bridge = bridgeHolding(undefined, () => {
      const proc = fakeAcpProcess()
      procs.push(proc)
      return proc
    })
    await runTurn(bridge, "gemini-4-neon", "reverted-2", "one")
    await bridge.realignSession("reverted-2", "reverted")
    await runTurn(bridge, "gemini-4-neon", "reverted-2", [
      userText("one"),
      agyTurn({ text: "reply one" }),
      userText("two"),
    ])
    const sent = procs[0]._state.prompts.at(-1)
    expect(procs[0]._state.newSessions).toBe(2)
    expect(sent[0].text).toContain("Earlier conversation, as plain text")
    expect(sent.at(-1).text).toBe("two")
  })
})
