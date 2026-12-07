import { describe, expect, test } from "bun:test"
import { SessionBridgeManager } from "../../src/bridge/registry.js"
import { antigravitySubagentRefusal } from "../../src/bridge/tools.js"
import { fakeBridgeContext } from "../helpers/bridge-context.js"
import { userText } from "../helpers/conversation.js"
import { fakeAcpProcess } from "../helpers/fake-acp-process.js"

describe("which subagent calls the relay refuses", () => {
  test.each<{ name: string; tool: string; input?: Record<string, unknown>; refused: boolean }>([
    {
      name: "an explicit Antigravity model",
      tool: "subagent",
      input: { model: "antigravity/gemini-4-neon" },
      refused: true,
    },
    { name: "an Antigravity model in any case", tool: "subagent", input: { model: " Antigravity/x " }, refused: true },
    {
      name: "another provider's model",
      tool: "subagent",
      input: { model: "anthropic/claude-sonnet-5-5" },
      refused: false,
    },
    { name: "a named agent with no model", tool: "subagent", input: { agent: "explore" }, refused: false },
    { name: "no input at all", tool: "subagent", refused: false },
    {
      name: "an Antigravity model on a tool that is not subagent",
      tool: "execute",
      input: { model: "antigravity/x" },
      refused: false,
    },
  ])("$name: refused=$refused", ({ tool, input, refused }) => {
    expect(antigravitySubagentRefusal(tool, input)?.match(/Refused/)?.[0]).toBe(refused ? "Refused" : undefined)
  })
})

describe("a relayed subagent call on an Antigravity model", () => {
  test("is answered immediately with an error and is not left waiting for OpenCode", async () => {
    const bridge = new SessionBridgeManager(fakeBridgeContext(), "/tmp/acp-test-dir", {
      createProc: () => fakeAcpProcess({ sessionId: "acp-guard", prompt: "never" }),
    })
    await bridge.createLanguageModel("gemini-4-neon").doStream({
      prompt: [userText("go")],
      headers: { "x-opencode-session-id": "guard-1" },
    } as any)
    const answer = await (bridge as any).handleIncomingMcpCall(
      "guard-1",
      "subagent",
      { model: "antigravity/gemini-4-neon", prompt: "x" },
      new AbortController().signal,
    )
    expect(answer).toMatchObject({
      isError: true,
      content: [{ text: expect.stringMatching(/second Antigravity session/) }],
    })
    expect((bridge as any).sessions.get("guard-1").activeTurn.awaitingOpenCode.size).toBe(0)
    await bridge.disposeAll()
  })
})
