import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext, partsOutcome, readStreamParts, waitUntil } from "../helpers/bridge-context.js"
import { agyTurn, toolResult, userText as user } from "../helpers/conversation.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

afterEach(() => resetSharedCatalogForTests())

/** A bridge whose agy answers each prompt when the test says so; `update` streams an ACP update into the turn. */
function rig(options: { idleReleaseMs?: number } = {}) {
  const answers: Array<(value: any) => void> = []
  const procs: any[] = []
  let onUpdate!: (sid: string, update: any) => void
  const ctx = fakeBridgeContext()
  ctx.session.context = () => Effect.succeed([{ type: "user", text: "go" }] as any)
  const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", {
    ...options,
    createProc: (procOptions) => {
      onUpdate = procOptions.onUpdate as any
      const proc = fakeAcpProcess(
        { sessionId: "acp-f", prompt: () => new Promise((resolve) => answers.push(resolve)) },
        procOptions,
      )
      procs.push(proc)
      return proc
    },
  })
  const sid = "ses-f"
  const headers = { "x-opencode-session-id": sid }
  const lm = bridge.createLanguageModel("gemini-4-neon")
  bridge.updateContextSnapshot(sid, { systemText: "", agent: "build", tools: {} })
  return { bridge, lm, sid, headers, answers, procs, update: (u: any) => onUpdate("acp-f", u) }
}

const chunk = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })

describe("an answer that mentions an error code is the answer, not an upstream failure", () => {
  test.each([
    "In gRPC, a PERMISSION_DENIED status means the caller lacks rights.",
    "RESOURCE_EXHAUSTED (code 429) is returned when a quota is used up.",
    "The log said: (code 403) forbidden",
  ])("%s", async (text) => {
    const t = rig()
    const { stream } = await t.lm.doStream({ prompt: [user("explain")], headers: t.headers } as any)
    await waitUntil(() => t.answers.length === 1)
    t.update(chunk(text))
    t.answers[0]({ stopReason: "end_turn" })
    const outcome = partsOutcome(await readStreamParts(stream))
    expect(outcome.filter(([kind]) => kind === "text").map(([, value]) => value)).toContain(text)
    expect(outcome.some(([kind]) => kind === "error")).toBe(false)
    expect(t.bridge.getAccessBlock()).toBeUndefined()
    await t.bridge.disposeAll()
  })

  test("agy's own `API error (attempt N)` line still stops the turn as access denied", async () => {
    const t = rig()
    const { stream } = await t.lm.doStream({ prompt: [user("go")], headers: t.headers } as any)
    await waitUntil(() => t.answers.length === 1)
    t.update(chunk("API error (attempt 1): PERMISSION_DENIED (code 403): access denied"))
    expect(partsOutcome(await readStreamParts(stream))).toContainEqual(["error", 403])
    expect(t.bridge.getAccessBlock()).toBeDefined()
    await t.bridge.disposeAll()
  })
})

describe("a turn that fails while OpenCode runs its tools", () => {
  /** First step: agy calls an OpenCode tool, which ends the step; OpenCode now runs it. */
  async function waitingOnOpenCode(t: ReturnType<typeof rig>) {
    const { stream } = await t.lm.doStream({ prompt: [user("go")], headers: t.headers } as any)
    await waitUntil(() => t.answers.length === 1)
    void (t.bridge as any).handleIncomingMcpCall(t.sid, "execute", {}, new AbortController().signal)
    const call = (await readStreamParts(stream)).find((p) => p.type === "tool-call")
    return call.toolCallId as string
  }
  const withResults = (t: ReturnType<typeof rig>, callId: string) =>
    t.lm.doStream({
      prompt: [
        user("go"),
        agyTurn({ tools: [{ type: "tool-call", toolCallId: callId, toolName: "execute", input: {} }] }),
        toolResult(callId, "ran", "execute"),
      ],
      headers: t.headers,
    } as any)

  test("a quota stop is shown on OpenCode's next request, which is not sent to agy as a new prompt", async () => {
    const t = rig()
    const callId = await waitingOnOpenCode(t)
    t.update(chunk("API error (attempt 3): RESOURCE_EXHAUSTED (code 429): Individual quota reached"))
    const { stream } = await withResults(t, callId)
    expect(partsOutcome(await readStreamParts(stream))).toContainEqual(["error", 402])
    expect(t.procs[0]._state.prompts).toHaveLength(1)
    await t.bridge.disposeAll()
  })

  test("a failed prompt is shown there too", async () => {
    const t = rig()
    const callId = await waitingOnOpenCode(t)
    // The fake's prompt is a plain promise: fail it through the bridge's own handler.
    ;(t.bridge as any).onPromptFailed(
      (t.bridge as any).sessions.get(t.sid),
      (t.bridge as any).sessions.get(t.sid).activeTurn,
      new Error("model exploded"),
      t.procs[0],
      "acp-f",
      "gemini-4-neon",
    )
    const parts = await readStreamParts((await withResults(t, callId)).stream)
    expect(parts.some((p) => p.type === "error" && String(p.error?.message).includes("model exploded"))).toBe(true)
    expect(t.procs[0]._state.prompts).toHaveLength(1)
    await t.bridge.disposeAll()
  })

  test("agy exiting is shown there too, instead of the request starting the prompt again", async () => {
    const t = rig()
    const callId = await waitingOnOpenCode(t)
    const session = (t.bridge as any).sessions.get(t.sid)
    ;(t.bridge as any).handleProcExit(session, t.procs[0], 1, null, "boom")
    const parts = await readStreamParts((await withResults(t, callId)).stream)
    expect(parts.some((p) => p.type === "error" && String(p.error?.message).includes("agy acp exited"))).toBe(true)
    expect(t.procs[0]._state.prompts).toHaveLength(1)
    await t.bridge.disposeAll()
  })
})

describe("a new agy process starts on agy's default model and mode, so they are set again (F30)", () => {
  test("after the idle release, the next turn sets the model again on the new process", async () => {
    const t = rig({ idleReleaseMs: 20 })
    const first = await t.lm.doStream({ prompt: [user("one")], headers: t.headers } as any)
    await waitUntil(() => t.answers.length === 1)
    t.answers[0]({ stopReason: "end_turn" })
    await readStreamParts(first.stream)
    await waitUntil(() => t.procs[0]._state.disposed === true || t.procs[0].isClosed, 2000)
    const second = await t.lm.doStream({
      prompt: [user("one"), agyTurn({ text: "ok" }), user("two")],
      headers: t.headers,
    } as any)
    await waitUntil(() => t.answers.length === 2)
    t.answers[1]({ stopReason: "end_turn" })
    await readStreamParts(second.stream)
    expect(t.procs).toHaveLength(2)
    expect(t.procs[0]._state.setModels).toHaveLength(1)
    expect(t.procs[1]._state.setModels).toHaveLength(1)
    await t.bridge.disposeAll()
  })
})
