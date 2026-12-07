import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext, waitUntil } from "../helpers/bridge-context.js"

const OPTIONS = [
  { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
  { optionId: "reject_once", kind: "reject_once", name: "Reject" },
]

/** OpenCode's permission API with one prompt that stays open until answered or withdrawn. */
function rig() {
  const pending: any[] = []
  const replies: any[] = []
  let interrupted = false
  const ctx = fakeBridgeContext()
  ctx.permission = {
    assert: (input: any) =>
      Effect.suspend(() => {
        pending.push({ id: `perm-${pending.length + 1}`, sessionID: input.sessionID, metadata: input.metadata })
        return Effect.never
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            interrupted = true
          }),
        ),
      ),
    list: () => Effect.sync(() => pending),
    reply: (input: any) =>
      Effect.sync(() => {
        replies.push(input)
      }),
  }
  const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir")
  bridge.updateContextSnapshot("perm-open", { systemText: "", agent: "build", tools: {} })
  const s = (bridge as any).getOrCreateSession("perm-open")
  const ask = () =>
    (bridge as any).handlePermissionRequest(s, {
      options: OPTIONS,
      toolCall: { kind: "execute", name: "run", title: "ls", rawInput: { command: "ls" } },
    })
  return { bridge, ask, pending, replies, interrupted: () => interrupted }
}

// ACP: when a turn ends, the client MUST answer agy's open permission requests with "cancelled".
describe("ending a turn answers agy's open permission requests", () => {
  test("Esc answers agy 'cancelled', withdraws the prompt from OpenCode, and stops waiting on it", async () => {
    const t = rig()
    const answer = t.ask()
    await waitUntil(() => t.pending.length === 1)
    await t.bridge.handleInterrupt("perm-open", "Interrupted by user")
    expect(await answer).toEqual({ outcome: "cancelled" })
    await waitUntil(() => t.replies.length === 1 && t.interrupted())
    expect(t.replies[0]).toMatchObject({ sessionID: "perm-open", requestID: "perm-1", decision: "reject" })
  })

  test("only the plugin's own prompt is withdrawn, found by its marker", async () => {
    const t = rig()
    t.pending.push({ id: "someone-elses", sessionID: "perm-open", metadata: { tool: "bash" } })
    const answer = t.ask()
    await waitUntil(() => t.pending.length === 2)
    await t.bridge.handleInterrupt("perm-open")
    await answer
    await waitUntil(() => t.replies.length === 1)
    expect(t.replies.map((r) => r.requestID)).toEqual(["perm-2"])
  })
})
