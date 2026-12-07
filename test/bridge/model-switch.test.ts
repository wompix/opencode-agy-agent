import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../../src/bridge/registry.js"
import { fakeBridgeContext, runTurn } from "../helpers/bridge-context.js"
import { agyTurn, foreignTurn, userText } from "../helpers/conversation.js"
import { agySessionStorageKey, fakeAcpProcess } from "../helpers/fake-acp-process.js"

afterEach(() => resetSharedCatalogForTests())

/**
 * Switching to an Antigravity model after turns on another provider's model. When agy still has its session it keeps
 * it, with everything it knew, and gets only the turns it missed as plain text; only a conversation agy has no session
 * for gets the whole history.
 */
const SESSION = "ses-switch"
const instructions = "Instructions from: /repo/AGENTS.md\nAlways use tabs."

/** A bridge with one fake agy; `turn` sends a prompt and returns what agy was given for it. */
function rig(options: { readonly agySession: boolean; readonly stored: () => unknown[] }) {
  const proc = fakeAcpProcess()
  const ctx = fakeBridgeContext(options.agySession ? { [agySessionStorageKey(SESSION)]: "acp-kept" } : {})
  ctx.session.context = () => Effect.suspend(() => Effect.succeed(options.stored() as any))
  const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", { createProc: () => proc })
  const turn = async (prompt: unknown[]) => {
    await runTurn(bridge, "gemini-4-neon", SESSION, prompt)
    return proc._state.prompts.at(-1) as any[]
  }
  return { bridge, proc, turn }
}

describe("switching back to Antigravity from another provider's model", () => {
  const conversation = [
    userText("write foo"),
    agyTurn({ text: "Wrote foo." }),
    userText("now bar"),
    foreignTurn("Did bar."),
    userText("and baz"),
  ]
  const stored = () => [
    { type: "user", text: "write foo" },
    { type: "assistant" },
    { type: "user", text: "now bar" },
    { type: "assistant" },
    { type: "user", text: "and baz" },
  ]

  test("agy keeps its session, resumed rather than replaced", async () => {
    const t = rig({ agySession: true, stored })
    await t.turn(conversation)
    expect({
      newSessions: t.proc._state.newSessions,
      methods: t.proc._state.sessionParams.map((p: any) => p.method),
    }).toEqual({
      newSessions: 0,
      methods: ["resume"],
    })
    await t.bridge.disposeAll()
  })

  test("agy gets only the turns it missed as plain text, then the new message", async () => {
    const t = rig({ agySession: true, stored })
    const sent = await t.turn(conversation)
    expect(sent).toEqual([
      { type: "text", text: expect.stringContaining("[Historical user]: now bar") },
      { type: "text", text: "and baz" },
    ])
    expect(sent[0].text).toContain("[Historical assistant]: Did bar.")
    // What agy already has is not sent again.
    expect(sent[0].text).not.toMatch(/write foo|Wrote foo\./)
    await t.bridge.disposeAll()
  })

  test("the next turn after the catch-up is a normal one", async () => {
    const t = rig({ agySession: true, stored })
    await t.turn(conversation)
    const sent = await t.turn([...conversation, agyTurn({ text: "Did baz." }), userText("thanks")])
    expect(sent).toEqual([{ type: "text", text: "thanks" }])
    await t.bridge.disposeAll()
  })

  test("a conversation agy has no session for gets a new session and the whole history", async () => {
    const t = rig({ agySession: false, stored })
    const sent = await t.turn(conversation)
    expect(t.proc._state.newSessions).toBe(1)
    expect(sent[0].text).toContain("Earlier conversation, as plain text")
    expect(sent[0].text).toContain("write foo")
    expect(sent[0].text).toContain("Did bar.")
    await t.bridge.disposeAll()
  })

  test.each([
    { name: "a session agy still has", agySession: true },
    { name: "a conversation agy has no session for", agySession: false },
  ])("OpenCode's own messages (discovered instructions) are left out for $name", async ({ agySession }) => {
    const t = rig({
      agySession,
      stored: () => [
        { type: "user", text: "write foo" },
        { type: "assistant" },
        { type: "synthetic", text: instructions, metadata: { instruction: { paths: ["/repo/AGENTS.md"] } } },
        { type: "assistant" },
        { type: "user", text: "and baz" },
      ],
    })
    const sent = await t.turn([
      userText("write foo"),
      agyTurn({ text: "Wrote foo." }),
      userText(instructions),
      foreignTurn("Did bar."),
      userText("and baz"),
    ])
    expect(JSON.stringify(sent)).not.toContain("Always use tabs")
    expect(JSON.stringify(sent)).toContain("Did bar.")
    await t.bridge.disposeAll()
  })
})
