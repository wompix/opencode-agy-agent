import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext } from "../helpers/bridge-context.js"
import { agySessionStorageKey } from "../helpers/fake-acp-process.js"

describe("deleting a conversation", () => {
  test("keeps its session while a request is still being set up, and drops it once that is over", async () => {
    const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir")
    const session = (bridge as any).getOrCreateSession("delete-during-setup")
    session.foregroundCount = 1
    await bridge.deleteSession("delete-during-setup")
    // Still tracked, so a process that request starts is released by the idle reaper instead of running untracked.
    const duringSetup = bridge.hasSession("delete-during-setup")

    session.foregroundCount = 0
    await bridge.deleteSession("delete-during-setup")
    expect({ duringSetup, afterSetup: bridge.hasSession("delete-during-setup") }).toEqual({
      duringSetup: true,
      afterSetup: false,
    })
  })
})

describe("cleanup the plugin used to skip", () => {
  test("deleting a conversation not loaded since OpenCode started still forgets its stored agy id", async () => {
    const key = agySessionStorageKey("old-conversation")
    const ctx = fakeBridgeContext({ [key]: "acp-old" })
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir")
    expect(bridge.hasSession("old-conversation")).toBe(false)
    await bridge.disposeSession("old-conversation", "deleted")
    expect(await Effect.runPromise(ctx.storage.get(key))).toBeUndefined()
    await bridge.disposeAll()
  })

  test("agy's process exiting withdraws the questions and permission prompts it left open", async () => {
    const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir") as any
    const session = bridge.getOrCreateSession("s")
    const form = new AbortController()
    const permission = new AbortController()
    session.openForms.add(form)
    session.openPermissions.add(permission)
    const proc = { isClosed: false }
    session.proc = proc
    bridge.handleProcExit(session, proc, 1, null, "")
    expect(form.signal.aborted).toBe(true)
    expect(permission.signal.aborted).toBe(true)
    await bridge.disposeAll()
  })
})
