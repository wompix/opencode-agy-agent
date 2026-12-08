import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { AgyTitles } from "../../src/bridge/titles.js"
import { ACP_PROVIDER_ID } from "../../src/prompt/history.js"
import { fakeBridgeContext } from "../helpers/bridge-context.js"

describe("agy's own conversation titles", () => {
  test("are kept for OpenCode's title request, and nothing renames the conversation (OpenCode owns titles)", async () => {
    const updates: unknown[] = []
    const ctx = fakeBridgeContext()
    ctx.session.update = (input: unknown) => {
      updates.push(input)
      return Effect.void
    }
    const bridge: any = new SessionBridgeManager(ctx, "/tmp/acp-test-dir")
    const session = bridge.getOrCreateSession("title-1")
    const waiting = bridge.waitForAgyTitle("title-1")
    bridge.handleAcpUpdate(session, { sessionUpdate: "session_info_update", title: "Why Onions Make You Cry" })
    expect(await waiting).toBe("Why Onions Make You Cry")
    bridge.handleAcpUpdate(session, { sessionUpdate: "session_info_update", title: "A later one" })
    expect(await bridge.waitForAgyTitle("title-1")).toBe("A later one")
    expect(updates).toEqual([])
    await bridge.disposeAll()
  })

  test("a deleted conversation's title is dropped, and a request still waiting gets none", async () => {
    const bridge: any = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir")
    const waiting = bridge.waitForAgyTitle("title-2")
    await bridge.disposeSession("title-2", "deleted")
    expect(await waiting).toBeUndefined()
    await bridge.disposeAll()
  })

  test("the conversation's provider is read from OpenCode's session model; none when it has none", async () => {
    const bridge = new SessionBridgeManager(
      fakeBridgeContext({
        sessionInfo: (sessionID) =>
          sessionID === "on-agy" ? { model: { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" } } : {},
      }),
      "/tmp/acp-test-dir",
    )
    expect(await bridge.conversationProvider("on-agy")).toBe(ACP_PROVIDER_ID)
    expect(await bridge.conversationProvider("no-model")).toBeUndefined()
    await bridge.disposeAll()
  })

  test("a failed session lookup counts as unknown, not as an error", async () => {
    const bridge = new SessionBridgeManager(
      fakeBridgeContext({
        sessionInfo: () => {
          throw new Error("gone")
        },
      }),
      "/tmp/acp-test-dir",
    )
    expect(await bridge.conversationProvider("x")).toBeUndefined()
    await bridge.disposeAll()
  })
})

describe("AgyTitles", () => {
  test("a title that already arrived is answered at once", async () => {
    const titles = new AgyTitles()
    titles.note("s", "Ready")
    expect(await titles.wait("s", 10)).toBe("Ready")
  })

  test("only a non-empty string counts, kept on one line and cut to OpenCode's 100 characters", async () => {
    const titles = new AgyTitles()
    titles.note("s", 42)
    titles.note("s", "   ")
    expect(await titles.wait("s", 5)).toBeUndefined()
    titles.note("t", `  Two\nlines ${"x".repeat(200)}`)
    const title = (await titles.wait("t", 5))!
    expect(title.startsWith("Two lines x")).toBe(true)
    expect(Array.from(title).length).toBe(100)
    expect(title.endsWith("...")).toBe(true)
  })

  test("a wait that runs out is not repeated: a second request for the conversation answers at once", async () => {
    const titles = new AgyTitles()
    expect(await titles.wait("s", 5)).toBeUndefined()
    const startedAt = Date.now()
    expect(await titles.wait("s", 5_000)).toBeUndefined()
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    titles.note("s", "Late")
    expect(await titles.wait("s", 5)).toBe("Late")
  })

  test("an aborted request stops waiting", async () => {
    const titles = new AgyTitles()
    const controller = new AbortController()
    const waiting = titles.wait("s", 5_000, controller.signal)
    controller.abort()
    expect(await waiting).toBeUndefined()
    titles.note("s", "After")
    expect(await titles.wait("s", 5)).toBe("After")
  })
})
