import { describe, expect, test } from "bun:test"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext, partsOutcome, readStreamParts, waitUntil } from "../helpers/bridge-context.js"
import { userText } from "../helpers/conversation.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
const bridgeWith = (createProc: () => any) =>
  new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir", { createProc })

/** Opens a turn of `lm` and hands back OpenCode's stream for it, before anything has been read. */
const open = (lm: any, sessionID: string, prompt: readonly unknown[]) =>
  lm.doStream({ prompt, headers: { "x-opencode-session-id": sessionID } })

const finishOf = (parts: readonly any[]) => partsOutcome(parts).at(-1)

describe("a new prompt while a turn is still live", () => {
  /** An agy whose first prompt never settles, so the follow-up arrives while that turn is genuinely in flight. */
  function hangingAgy() {
    const prompts: string[] = []
    const cancels: string[] = []
    const proc = fakeAcpProcess({
      sessionId: "acp-steer-1",
      notifyCancel: (sid) => void cancels.push(sid),
      cancel: (sid) => {
        cancels.push(sid)
        return true
      },
      prompt: ({ sid }) => {
        prompts.push(sid)
        return prompts.length === 1 ? new Promise<any>(() => {}) : { stopReason: "end_turn" }
      },
    })
    const bridge = bridgeWith(() => proc)
    return { bridge, prompts, cancels, lm: bridge.createLanguageModel("gemini-4-hydrogen") }
  }

  test("interrupts the first turn instead of hanging", async () => {
    const { bridge, prompts, cancels, lm } = hangingAgy()
    const first = await open(lm, "ses-steer", [userText("count to a hundred")])
    const firstParts = readStreamParts(first.stream)
    await waitUntil(() => prompts.length === 1)

    const second = await open(lm, "ses-steer", [userText("actually, stop")])
    const secondParts = await readStreamParts(second.stream)

    // The superseded turn is cancelled upstream and the new turn runs.
    expect({ cancelled: cancels.length > 0, prompts: prompts.length, end: finishOf(secondParts) }).toEqual({
      cancelled: true,
      prompts: 2,
      end: ["finish", "stop"],
    })
    // The first stream settles (with an error part) rather than hanging forever.
    const settled = await Promise.race([firstParts.then(() => "settled"), pause(3000).then(() => "hung")])
    expect(settled).toBe("settled")
    await bridge.disposeAll()
  })

  test("is not mistaken for a continuation when its tool result matches nothing in flight", async () => {
    const { bridge, prompts, lm } = hangingAgy()
    const first = await open(lm, "ses-stale", [userText("turn one")])
    const firstParts = readStreamParts(first.stream)
    await waitUntil(() => prompts.length === 1)

    const second = await open(lm, "ses-stale", [
      userText("turn two"),
      { role: "tool", content: [{ type: "tool-result", toolCallId: "oc_relay_99", result: "nope" }] },
    ])
    const secondParts = await readStreamParts(second.stream)
    expect({ end: finishOf(secondParts), prompts: prompts.length }).toEqual({ end: ["finish", "stop"], prompts: 2 })
    await Promise.race([firstParts, pause(3000)])
    await bridge.disposeAll()
  })
})

describe("a follow-up prompt while the cancelled one has not settled", () => {
  test("waits for it to settle before sending the new prompt", async () => {
    const order: string[] = []
    let settleFirst!: (value: unknown) => void
    const procs: unknown[] = []
    const bridge = bridgeWith(() => {
      const proc = fakeAcpProcess({
        sessionId: "acp-settle-1",
        prompt: async () => {
          if (order.length > 0) {
            order.push("p2-sent")
            return { stopReason: "end_turn" }
          }
          order.push("p1-sent")
          const value = await new Promise((resolve) => {
            settleFirst = resolve
          })
          order.push("p1-settled")
          return value
        },
      })
      procs.push(proc)
      return proc
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const first = await open(lm, "ses-settle-order", [userText("one")])
    await waitUntil(() => order.length === 1)

    // Turn 2 starts while turn 1's prompt is still unsettled server-side.
    const secondOpening = open(lm, "ses-settle-order", [userText("two")])
    await pause(100)
    expect({ order, procs: procs.length }).toEqual({ order: ["p1-sent"], procs: 1 })

    settleFirst({ stopReason: "end_turn" })
    const secondParts = await readStreamParts((await secondOpening).stream)
    expect({ end: finishOf(secondParts), order, procs: procs.length }).toEqual({
      end: ["finish", "stop"],
      order: ["p1-sent", "p1-settled", "p2-sent"],
      procs: 1,
    })
    // The superseded turn's stream ends with an error part instead of hanging (an interrupt must not orphan it).
    expect(partsOutcome(await readStreamParts(first.stream)).some(([type]) => type === "error")).toBe(true)
    await bridge.disposeAll()
  })

  test("tears down a wedged prompt after the settle timeout so the next turn starts fresh", async () => {
    const procs: any[] = []
    let prompts = 0
    const bridge = bridgeWith(() => {
      const proc = fakeAcpProcess({
        sessionId: `acp-hang-${procs.length}`,
        prompt: async () => {
          // Only the very first prompt wedges: the replacement process answers, so the follow-up can finish.
          if (++prompts === 1) await new Promise(() => {})
          return { stopReason: "end_turn" }
        },
      })
      procs.push(proc)
      return proc
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const first = await open(lm, "ses-settle-hang", [userText("one")])
    void readStreamParts(first.stream).catch(() => {})
    const startedAt = Date.now()
    const second = await open(lm, "ses-settle-hang", [userText("two")])
    const secondParts = await readStreamParts(second.stream)

    expect({
      end: finishOf(secondParts),
      boundedWait: Date.now() - startedAt < 10000,
      procs: procs.length,
      wedgedDisposed: procs[0].disposed,
      serving: (bridge as any).getOrCreateSession("ses-settle-hang").proc === procs[1],
      live: bridge.liveProcessCount(),
    }).toEqual({
      end: ["finish", "stop"],
      boundedWait: true,
      procs: 2,
      wedgedDisposed: true,
      serving: true,
      live: 1,
    })
    await bridge.disposeAll()
  }, 15000)
})

describe("a request cancelled before it is dispatched", () => {
  test("sends no prompt and keeps the history handoff armed", async () => {
    let prompts = 0
    const bridge = bridgeWith(() =>
      fakeAcpProcess({
        sessionId: "acp-cancel",
        prompt: () => {
          prompts++
          return { stopReason: "end_turn" }
        },
      }),
    )
    const abort = new AbortController()
    abort.abort()
    await expect(
      bridge.createLanguageModel("gemini-4-neon").doStream({
        prompt: [userText("hello")],
        headers: { "x-opencode-session-id": "cancel-1" },
        abortSignal: abort.signal,
      } as any),
    ).rejects.toBeDefined()
    // The fresh session owns no history yet, so the next real turn must restore it.
    expect({ prompts, handoffArmed: (bridge as any).sessions.get("cancel-1").pendingFreshHandoff }).toEqual({
      prompts: 0,
      handoffArmed: true,
    })
  })
})
