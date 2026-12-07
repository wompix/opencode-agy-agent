import { describe, expect, test } from "bun:test"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { acpToolsSignatureFor } from "../../src/bridge/tools.js"
import { fakeBridgeContext, partsOutcome, providerErrorOf, runTurn } from "../helpers/bridge-context.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

const SESSION = "ses-tools"
const tool: { description: string; input: Record<string, unknown> } = { description: "r", input: { type: "object" } }
const snapshotOf = (tools: Record<string, typeof tool>) => ({ systemText: "", agent: "build", tools })

describe("which tools the relay serves", () => {
  test.each<{ name: string; tools?: Record<string, typeof tool>; relayed: number }>([
    { name: "no snapshot yet", tools: undefined, relayed: 0 },
    { name: "only tools agy runs itself (read)", tools: { read: tool }, relayed: 0 },
    { name: "a tool agy does not have (mytool)", tools: { mytool: tool }, relayed: 1 },
  ])("$name: $relayed relayed", ({ tools, relayed }) => {
    const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir")
    if (tools) bridge.updateContextSnapshot(SESSION, snapshotOf(tools))
    const snapshot = (bridge as any).sessions.get(SESSION)?.contextSnapshot
    expect(snapshot?.mcpDescriptors.length ?? 0).toBe(relayed)
  })
})

describe("a tool added in the middle of a conversation", () => {
  test("refreshes the agy session on the same process", async () => {
    const newSessions: any[] = []
    const procs: any[] = []
    const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir", {
      createProc: () => {
        const proc = fakeAcpProcess({
          newSession: (params) => {
            newSessions.push(params)
            return { sessionId: `acp-sess-${newSessions.length}` }
          },
        })
        procs.push(proc)
        return proc
      },
    })
    const session = () => (bridge as any).getOrCreateSession(SESSION)

    // The first turn creates the agy session before any tool snapshot exists.
    await runTurn(bridge, "gemini-4-neon", SESSION, "first")
    expect({
      newSessions: newSessions.length,
      servers: newSessions[0].mcpServers.length,
      id: session().acpSessionId,
    }).toEqual({
      newSessions: 1,
      servers: 1,
      id: "acp-sess-1",
    })

    // The next turn brings a real tool (the context hook runs before doStream in the plugin).
    bridge.updateContextSnapshot(SESSION, snapshotOf({ mytool: tool }))
    const parts = await runTurn(bridge, "gemini-4-neon", SESSION, "hello with tools")
    expect(providerErrorOf(parts)).toBeUndefined()
    expect(partsOutcome(parts).at(-1)).toEqual(["finish", "stop"])
    expect({
      newSessions: newSessions.length,
      id: session().acpSessionId,
      procs: procs.length,
      sameProc: session().proc === procs[0],
    }).toEqual({
      newSessions: 2,
      id: "acp-sess-2",
      procs: 1,
      sameProc: true,
    })
    await bridge.disposeAll()
  })
})

describe("the tool snapshot the relay is built from", () => {
  const schema = { type: "object", properties: { x: { type: "string" } } }
  const otherSchema = { type: "object", properties: { y: { type: "number" } } }

  /** Records `mytool` with a description and schema, and returns the snapshot the bridge then holds. */
  function recorded(bridge: SessionBridgeManager, description: string, input: Record<string, unknown>) {
    bridge.updateContextSnapshot("sess-sig", snapshotOf({ mytool: { description, input } }))
    return (bridge as any).sessions.get("sess-sig").contextSnapshot
  }

  test("is rebuilt when a tool's description changes under the same name", async () => {
    const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir")
    const before = recorded(bridge, "does A", schema)
    const after = recorded(bridge, "does B", schema)
    expect({
      rebuilt: after !== before,
      described: [before, after].map((s) => s.mcpDescriptors[0].description),
    }).toEqual({
      rebuilt: true,
      described: ["does A", "does B"],
    })
    await bridge.disposeAll()
  })

  test("is rebuilt when a tool's schema changes under the same name and description", async () => {
    const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir")
    const before = recorded(bridge, "does B", schema)
    const after = recorded(bridge, "does B", otherSchema)
    expect({ rebuilt: after !== before, schema: after.mcpDescriptors[0].inputSchema }).toEqual({
      rebuilt: true,
      schema: otherSchema,
    })
    await bridge.disposeAll()
  })

  test("is kept as it is when the same tools arrive again", async () => {
    const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir")
    const before = recorded(bridge, "does B", otherSchema)
    expect(recorded(bridge, "does B", otherSchema)).toBe(before)
    await bridge.disposeAll()
  })

  test("gets a small signature however large the tool set is", async () => {
    const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir")
    const tools: Record<string, typeof tool> = {}
    for (let i = 0; i < 200; i++) {
      tools[`tool_${i}`] = { description: "d".repeat(500), input: { type: "object", note: "x".repeat(1000) } }
    }
    bridge.updateContextSnapshot("sess-big", snapshotOf(tools))
    const session = (bridge as any).sessions.get("sess-big")
    expect(
      [session.contextSnapshot.toolSignature, acpToolsSignatureFor(session)].map((s: string) => s.length < 64),
    ).toEqual([true, true])
    await bridge.disposeAll()
  })
})

describe("refreshing the agy session after a tool change", () => {
  /** A live session whose tool set changed, on a fake process whose `session/new` waits until released. */
  const setup = (sessionID: string) => {
    const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir")
    const s = (bridge as any).getOrCreateSession(sessionID)
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const newSessionCalls: string[] = []
    const closed: string[] = []
    const opened = () => newSessionCalls.map((_, i) => `acp-fresh-${i + 1}`)
    s.proc = {
      isClosed: false,
      closeSession: async (id: string) => {
        closed.push(id)
      },
      newSession: async () => {
        await gate
        const id = `acp-fresh-${newSessionCalls.push("x")}`
        return { sessionId: id }
      },
      cancel: async () => true,
      dispose: async () => {},
    }
    s.acpSessionId = "acp-old"
    s.acpToolsSignature = "tools-before-the-change"
    return { bridge, s, release, newSessionCalls, closed, opened }
  }

  test("two requests during one refresh share it: agy gets one new session, not two", async () => {
    const { bridge, s, release, newSessionCalls } = setup("refresh-twice")
    const first = (bridge as any).ensureAcpSession(s)
    const second = (bridge as any).ensureAcpSession(s)
    await Promise.resolve()
    release()
    const served = await Promise.all([first, second])
    expect({ newSessions: newSessionCalls.length, ids: served.map((r) => r.acpSessionId) }).toEqual({
      newSessions: 1,
      ids: ["acp-fresh-1", "acp-fresh-1"],
    })
    await bridge.disposeAll()
  })

  test("deleting the conversation mid-refresh waits for it, and nothing is installed or stored afterwards", async () => {
    const { bridge, s, release, closed, opened } = setup("refresh-then-delete")
    const refreshing = (bridge as any).ensureAcpSession(s).catch(() => undefined)
    await Promise.resolve()
    const deleting = bridge.deleteSession("refresh-then-delete")
    release()
    await Promise.all([refreshing, deleting])
    expect({ installed: s.acpSessionId, stored: await (bridge as any).runStorageGet("refresh-then-delete") }).toEqual({
      installed: undefined,
      stored: undefined,
    })
    // Any session the refresh opened is not left open on the process.
    expect(closed).toEqual(expect.arrayContaining(opened()))
    await bridge.disposeAll()
  })

  test("a refresh whose new session arrives after a reset began closes it and installs nothing", async () => {
    const { bridge, s, release, closed } = setup("refresh-overtaken")
    // Let the refresh reach `session/new` before the reset begins.
    await (bridge as any).mcpRelay.start()
    const refreshing = (bridge as any).ensureAcpSession(s).catch(() => undefined)
    await new Promise((r) => setTimeout(r, 10))
    const resetting = bridge.softResetForHandoff("refresh-overtaken")
    release()
    await Promise.all([refreshing, resetting])
    // The overtaken session is closed and never installed or stored. (The waiting request then opens a fresh one on
    // the kept process: that is the normal handoff after a soft reset.)
    expect(closed).toContain("acp-fresh-1")
    expect(s.acpSessionId).not.toBe("acp-fresh-1")
    expect(await (bridge as any).runStorageGet("refresh-overtaken")).not.toBe("acp-fresh-1")
    await bridge.disposeAll()
  })
})
