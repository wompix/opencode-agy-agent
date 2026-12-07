import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext, partsOutcome, readStreamParts, waitUntil } from "../helpers/bridge-context.js"
import { agyTurn, backgroundResult, toolResult, userText as user } from "../helpers/conversation.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

afterEach(() => resetSharedCatalogForTests())

/**
 * A person sends a message while agy works. OpenCode delivers it at the next step boundary: for this provider, the
 * request that carries the results of the OpenCode tools agy called (as OpenCode's claude-agent provider receives it).
 * agy answers the first prompt early with `end_turn` once a steer arrives, then the second with the turn's usage
 * (docs/FACTS.md F19); the fake below does the same.
 */
function rig(afterSteer: () => unknown) {
  const answers: Array<(value: any) => void> = []
  let onUpdate!: (sid: string, update: any) => void
  let proc: any
  const ctx = fakeBridgeContext()
  // OpenCode's stored conversation: the person's first message, then, once the steer is delivered, the rest.
  let steered = false
  ctx.session.context = () =>
    Effect.suspend(() => Effect.succeed((steered ? afterSteer() : [{ type: "user", text: "go" }]) as any))
  const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", {
    createProc: (options) => {
      onUpdate = options.onUpdate as any
      proc = fakeAcpProcess(
        {
          sessionId: "acp-steer",
          prompt: () => new Promise((resolve) => answers.push(resolve)),
        },
        options,
      )
      return proc
    },
  })
  const sid = "ses-steer"
  const headers = { "x-opencode-session-id": sid }
  const lm = bridge.createLanguageModel("gemini-4-neon")

  /** First step: agy calls an OpenCode tool, which ends the step with a tool call. */
  const firstStep = async () => {
    const { stream } = await lm.doStream({ prompt: [user("go")], headers } as any)
    await waitUntil(() => proc._state.prompts.length === 1)
    const relayed = (bridge as any).handleIncomingMcpCall(sid, "execute", {}, new AbortController().signal)
    const parts = await readStreamParts(stream)
    const call = parts.find((p) => p.type === "tool-call")
    return { call, relayed }
  }

  /** The continuation: the tool's result, plus the message the person steered in. */
  const continuation = async (callId: string, steer: string) => {
    steered = true
    const { stream } = await lm.doStream({
      prompt: [
        user("go"),
        agyTurn({ tools: [{ type: "tool-call", toolCallId: callId, toolName: "execute", input: {} }] }),
        toolResult(callId, "ran", "execute"),
        user(steer),
      ],
      headers,
    } as any)
    return stream
  }

  return {
    bridge,
    get prompts() {
      return proc._state.prompts as any[][]
    },
    answers,
    firstStep,
    continuation,
    update: (u: any) => onUpdate("acp-steer", u),
  }
}

const textOf = (parts: any[]) =>
  partsOutcome(parts)
    .filter(([kind]) => kind === "text")
    .map(([, delta]) => delta)
    .join("")

/** The OpenCode messages that follow the person's "go": agy's tool step, then what arrived at the boundary. */
const afterGo = (...boundary: unknown[]) => [
  { type: "user", text: "go" },
  { type: "assistant", content: [] },
  ...boundary,
]

describe("steering: a message the person sends while agy works", () => {
  test("reaches agy as a second prompt at the tool boundary, and the turn runs until agy answers it", async () => {
    const t = rig(() => afterGo({ type: "user", text: "also add tests" }))
    const { call, relayed } = await t.firstStep()
    const stream = await t.continuation(call.toolCallId, "also add tests")
    await waitUntil(() => t.prompts.length === 2)
    expect(t.prompts[1]).toEqual([{ type: "text", text: "also add tests" }])
    expect((await relayed).isError).toBeFalsy()

    // agy answers the first prompt at once, but the turn goes on.
    t.answers[0]({ stopReason: "end_turn" })
    t.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Adding tests." } })
    t.answers[1]({ stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } })
    const parts = await readStreamParts(stream)
    expect(partsOutcome(parts).filter(([kind]) => kind === "text" || kind === "finish")).toEqual([
      ["text", "Adding tests."],
      ["finish", "stop"],
    ])
    expect(parts.find((p) => p.type === "finish")?.usage.outputTokens.total).toBe(20)
    await t.bridge.disposeAll()
  })

  test("a call agy made while OpenCode ran the first still goes out after a steer", async () => {
    const t = rig(() => afterGo({ type: "user", text: "also add tests" }))
    const { call } = await t.firstStep()
    // agy calls a second OpenCode tool while the first step's call runs in OpenCode.
    void (t.bridge as any).handleIncomingMcpCall("ses-steer", "skill", {}, new AbortController().signal)
    const stream = await t.continuation(call.toolCallId, "also add tests")
    await waitUntil(() => t.prompts.length === 2)
    const parts = await readStreamParts(stream)
    expect(parts.filter((p) => p.type === "tool-call").map((p) => p.toolName)).toEqual(["skill"])
    await t.bridge.disposeAll()
  })

  test("a background result agy's own work produced joins the running turn at the boundary", async () => {
    const background = backgroundResult("42", "codemode", { id: "job_1" })
    const t = rig(() => afterGo(background))
    const { call } = await t.firstStep()
    const stream = await t.continuation(call.toolCallId, background.text)
    await waitUntil(() => t.prompts.length === 2)
    expect(t.prompts[1]).toEqual([{ type: "text", text: background.text }])
    t.answers[0]({ stopReason: "end_turn" })
    t.answers[1]({ stopReason: "end_turn" })
    await readStreamParts(stream)
    await t.bridge.disposeAll()
  })

  test("a steer that arrives just after agy finished starts the next prompt of the same turn", async () => {
    const t = rig(() => afterGo({ type: "user", text: "one more thing" }))
    const { call } = await t.firstStep()
    t.answers[0]({ stopReason: "end_turn" })
    await new Promise((r) => setTimeout(r, 5))
    const stream = await t.continuation(call.toolCallId, "one more thing")
    await waitUntil(() => t.prompts.length === 2)
    t.answers[1]({ stopReason: "end_turn" })
    expect(partsOutcome(await readStreamParts(stream)).at(-1)).toEqual(["finish", "stop"])
    await t.bridge.disposeAll()
  })

  test("OpenCode's own message at the boundary is never sent to agy (R10)", async () => {
    const t = rig(() => afterGo({ type: "synthetic", text: "Instructions from AGENTS.md" }))
    const { call } = await t.firstStep()
    const stream = await t.continuation(call.toolCallId, "Instructions from AGENTS.md")
    await new Promise((r) => setTimeout(r, 20))
    t.answers[0]({ stopReason: "end_turn" })
    await readStreamParts(stream)
    expect(t.prompts).toHaveLength(1)
    await t.bridge.disposeAll()
  })

  test("when it cannot be confirmed as the person's, nothing is sent and the turn says so", async () => {
    const t = rig(() => {
      throw new Error("lookup unavailable")
    })
    const { call } = await t.firstStep()
    const stream = await t.continuation(call.toolCallId, "also add tests")
    await new Promise((r) => setTimeout(r, 20))
    t.answers[0]({ stopReason: "end_turn" })
    const parts = await readStreamParts(stream)
    expect(t.prompts).toHaveLength(1)
    expect(textOf(parts)).toContain("was not sent to Antigravity")
    await t.bridge.disposeAll()
  })
})
