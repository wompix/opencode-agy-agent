import { describe, expect, test } from "bun:test"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { hasUnseenNonAcpAssistantHistory, TEXT_ONLY_HANDOFF_HEADER } from "../../src/prompt/history.js"
import { fakeBridgeContext, partsOutcome, providerErrorOf, runTurn } from "../helpers/bridge-context.js"
import { agyTurn, foreignTurn, userText } from "../helpers/conversation.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

/** A bridge whose agy session is already ensured (fresh or resumed), recording the one prompt it is sent. */
function capturingBridge(freshSession: boolean) {
  const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir")
  const sent: { prompt?: any[]; softResets: number } = { softResets: 0 }
  const softReset = (bridge as any).softResetForHandoff.bind(bridge)
  ;(bridge as any).softResetForHandoff = async (sessionID: string) => {
    sent.softResets++
    return softReset(sessionID)
  }
  ;(bridge as any).ensureAcpSession = async () => ({
    proc: fakeAcpProcess({
      sessionId: "acp-fresh",
      prompt: ({ prompt }) => {
        sent.prompt = prompt
        return { stopReason: "end_turn" }
      },
    }),
    acpSessionId: "acp-fresh",
    freshSession,
  })
  return { bridge, sent }
}

describe("history from another provider's model", () => {
  test("does not lock the thread: agy gets a fresh session and a plain-text handoff of the whole history", async () => {
    const { bridge, sent } = capturingBridge(true)
    const parts = await runTurn(bridge, "gemini-4-neon", "thin-sess", [
      userText("hello"),
      foreignTurn("foreign reply"),
      userText("continue in ACP"),
    ])

    expect(providerErrorOf(parts)).toBeUndefined()
    // The handoff itself is never echoed back; the turn simply completes.
    expect(partsOutcome(parts).filter(([type]) => type === "text")).toEqual([])
    expect(partsOutcome(parts).at(-1)).toEqual(["finish", "stop"])
    expect(sent.prompt).toMatchObject([
      { type: "text", text: expect.stringMatching(/^Earlier conversation, as plain text[\s\S]*foreign reply/) },
      { type: "text", text: "continue in ACP" },
    ])
    expect(JSON.stringify(sent.prompt)).not.toContain("thin_history_locked")
    // agy had no session before, so there was nothing to reset.
    expect({ softResets: sent.softResets, tracked: bridge.hasSession("thin-sess") }).toEqual({
      softResets: 0,
      tracked: true,
    })
    await bridge.disposeAll()
  })
})

describe("a fresh agy session after a failed resume", () => {
  const acpConversation = [
    userText("First ACP question"),
    agyTurn({ text: "ACP answer one" }),
    userText("Follow-up in ACP"),
  ]

  test.each([
    {
      name: "hands over earlier ACP turns as text, so the conversation is not silently lost",
      history: acpConversation,
      sent: [
        {
          type: "text",
          text: `${TEXT_ONLY_HANDOFF_HEADER}\n[Historical assistant]: ACP answer one\n`,
        },
        { type: "text", text: "Follow-up in ACP" },
      ],
    },
    {
      name: "sends a brand-new thread's only message raw",
      history: [userText("Hello fresh thread")],
      sent: [{ type: "text", text: "Hello fresh thread" }],
    },
  ])("$name", async ({ history, sent: expected }) => {
    const { bridge, sent } = capturingBridge(true)
    const parts = await runTurn(bridge, "gemini-4-neon", "fresh-sess", history)
    expect(providerErrorOf(parts)).toBeUndefined()
    expect(partsOutcome(parts).at(-1)).toEqual(["finish", "stop"])
    expect(sent.prompt).toEqual(expected as any)
    await bridge.disposeAll()
  })
})

describe("whether history holds a turn agy has not seen", () => {
  // A local status notice is the plugin's own line: neither a foreign turn nor a checkpoint agy has answered.
  const notice = agyTurn({ text: "notice", metadata: { localStatus: true } })

  test.each([
    {
      name: "a local notice alone creates no handoff",
      history: [userText("hi"), notice, userText("now?")],
      unseen: false,
    },
    {
      name: "a local notice after an ACP reply creates no handoff",
      history: [userText("a"), agyTurn({ text: "acp one" }), notice, userText("b")],
      unseen: false,
    },
    {
      name: "a local notice does not hide a foreign turn before it",
      history: [userText("a"), foreignTurn("spark reply"), notice, userText("b")],
      unseen: true,
    },
    {
      name: "a local notice is no ACP checkpoint that would hide an earlier foreign turn",
      history: [userText("a"), foreignTurn("spark reply"), notice, userText("back")],
      unseen: true,
    },
  ])("$name", ({ history, unseen }) => {
    expect(hasUnseenNonAcpAssistantHistory(history as any)).toBe(unseen)
  })
})
