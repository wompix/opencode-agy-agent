import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext } from "../helpers/bridge-context.js"

describe("conversation titles", () => {
  test("agy's own title updates are ignored: OpenCode owns titles, and renames stick", async () => {
    const updates: unknown[] = []
    const ctx = fakeBridgeContext()
    ctx.session.update = (input: unknown) => {
      updates.push(input)
      return Effect.void
    }
    const bridge: any = new SessionBridgeManager(ctx, "/tmp/acp-test-dir")
    const session = bridge.getOrCreateSession("title-1")
    for (const title of ["agy's idea of a title", "another one"]) {
      bridge.handleAcpUpdate(session, { sessionUpdate: "session_info_update", title })
    }
    expect(updates).toEqual([])
    await bridge.disposeAll()
  })
})
