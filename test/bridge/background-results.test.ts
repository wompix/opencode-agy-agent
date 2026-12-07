import { afterEach, describe, expect, test } from "bun:test"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../../src/bridge/registry.js"
import { BRIDGE_TEST_CWD, fakeBridgeContext, partsOutcome, runTurn } from "../helpers/bridge-context.js"
import { agyTurn, backgroundResult, userText } from "../helpers/conversation.js"
import { AGY_SESSION_STORAGE_PREFIX, fakeAcpProcess } from "../helpers/fake-acp-process.js"

const open: SessionBridgeManager[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map((bridge) => bridge.disposeAll()))
  resetSharedCatalogForTests()
})

/**
 * Work agy started through a relayed OpenCode tool (a subagent, a long Code Mode script) finishes later. OpenCode adds
 * its result as a `synthetic` `<background-result>` message and wakes the session on its own. No person sent that, so
 * agy gets no turn from it; it gets the result with the person's next message.
 */
const background = backgroundResult("Found 3 files", "subagent", { description: "scan" })
const RESULT = background.text
const agyReply = agyTurn({ text: "Started a subagent." })
const SCAN = { type: "user", text: "scan the repo" }

/** One turn on a conversation agy already has a session for, over OpenCode's `stored` messages. */
async function turnOver(stored: readonly unknown[], prompt: readonly unknown[]) {
  const procs: any[] = []
  const storage = { [`${AGY_SESSION_STORAGE_PREFIX}ses-bg`]: "acp-bg" }
  const bridge = new SessionBridgeManager(
    fakeBridgeContext({ storage, sessionContext: () => [...stored] }),
    BRIDGE_TEST_CWD,
    {
      createProc: () => {
        const proc = fakeAcpProcess()
        procs.push(proc)
        return proc
      },
    },
  )
  open.push(bridge)
  const parts = await runTurn(bridge, "gemini-4-neon", "ses-bg", prompt)
  return { procs, parts }
}

describe("the automatic wake after a background result", () => {
  test("sends agy nothing and says the result waits for the next message", async () => {
    const t = await turnOver(
      [SCAN, { type: "assistant" }, background],
      [userText("scan the repo"), agyReply, userText(RESULT)],
    )
    expect(t.procs).toHaveLength(0)
    expect(partsOutcome(t.parts)).toContainEqual(["text", expect.stringContaining("next message")])
    expect(t.parts.find((p) => p.type === "finish")?.finishReason).toMatchObject({ raw: "background_result_held" })
  })
})

describe("what agy gets with the person's next message", () => {
  const held = agyTurn({ text: "held", metadata: { localStatus: true } })

  test.each([
    {
      name: "the held background result together with the message",
      stored: [
        SCAN,
        { type: "assistant" },
        background,
        { type: "assistant" },
        { type: "user", text: "what did it find?" },
      ],
      prompt: [userText("scan the repo"), agyReply, userText(RESULT), held, userText("what did it find?")],
      sent: [
        { type: "text", text: RESULT },
        { type: "text", text: "what did it find?" },
      ],
    },
    {
      name: "only the message, when OpenCode's other synthetic messages (discovered instructions) came in between",
      stored: [
        SCAN,
        { type: "assistant" },
        {
          type: "synthetic",
          text: "Instructions from: /repo/AGENTS.md\nAlways use tabs.",
          metadata: { instruction: { paths: ["/repo/AGENTS.md"] } },
        },
        { type: "user", text: "what did it find?" },
      ],
      prompt: [
        userText("scan the repo"),
        agyReply,
        userText("Instructions from: /repo/AGENTS.md\nAlways use tabs."),
        userText("what did it find?"),
      ],
      sent: [{ type: "text", text: "what did it find?" }],
    },
    {
      name: "only the message, when the result was already handed over",
      stored: [
        SCAN,
        { type: "assistant" },
        background,
        { type: "user", text: "what did it find?" },
        { type: "assistant" },
        { type: "user", text: "thanks" },
      ],
      prompt: [
        userText("scan the repo"),
        agyReply,
        userText(RESULT),
        userText("what did it find?"),
        agyReply,
        userText("thanks"),
      ],
      sent: [{ type: "text", text: "thanks" }],
    },
  ])("$name", async ({ stored, prompt, sent }) => {
    const t = await turnOver(stored, prompt)
    expect(t.procs[0]._state.prompts[0]).toEqual(sent)
  })
})
